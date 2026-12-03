import {HyperionWorker} from "./hyperionWorker";
import {Api} from "../addons/wirejs-native";
import {ApiResponse} from "@elastic/elasticsearch";
import {cargo, queue} from 'async';
import {Serialize} from "../addons/wirejs-native";
import {Action, Type} from "../addons/wirejs-native/wirejs-serialize";
import {debugLog, hLog} from "../helpers/common_functions";
import {createHash} from "crypto";
import {Message, Options} from "amqplib";

import flatstr from 'flatstr';

import {index_queues} from "../definitions/index-queues";
import {AbiDefinitions} from "../definitions/abi_def";
import {Abi} from "../addons/wirejs-native/wirejs-rpc-interfaces";

const abi_remapping = {
    "_Bool": "bool"
};

interface QueuePayload {
    queue: string;
    content: Buffer;
    headers?: any;
}

function extractDeltaStruct(deltas) {
    const deltaStruct = {};
    for (const table_delta of deltas) {
        if (table_delta[0] === "table_delta_v0" || table_delta[0] === "table_delta_v1") {
            deltaStruct[table_delta[1].name] = table_delta[1].rows;
        }
    }
    return deltaStruct;
}

interface HyperionLightBlock {
    '@timestamp': string;
    block_num: number;
    block_id: string;
    prev_id: string;
    producer: string;
    new_producers: {
        version: number;
        producers: {
            block_signing_key: string;
            producer_name: string;
        }[];
    };
    schedule_version: number;
    cpu_usage: number;
    net_usage: number;
}

function bufferFromJson(data: any, useFlatstr?: boolean) {
    if (useFlatstr) {
        return Buffer.from(flatstr(JSON.stringify(data)));
    } else {
        return Buffer.from(JSON.stringify(data));
    }
}

export default class MainDSWorker extends HyperionWorker {

    ch_ready = false;
    private consumerQueue;
    private preIndexingQueue;
    private abi: any;
    public types: Map<string, Type>;
    private tables = new Map();
    private allowStreaming = false;
    private dsPoolMap = {};
    private ds_pool_counters = {};
    private block_emit_idx = 1;
    private local_block_count = 0;
    common: any;
    tableHandlers = {};
    api: Api;

    // generic queue id
    emit_idx = 1;
    dyn_emit_idx = 1;
    tbl_acc_emit_idx = 1;
    tbl_vote_emit_idx = 1;
    tbl_prop_emit_idx = 1;
    delta_emit_idx = 1;
    temp_delta_counter = 0;
    private monitoringLoop: NodeJS.Timeout;

    autoBlacklist: Map<string, any[]> = new Map();

    lastSelectedWorker = 0;
    deltaRemovalQueue: string;

    allowedDynamicContracts: Set<string> = new Set<string>();

    backpressureQueue: any[] = [];
    waitToSend = false;

    constructor() {

        super();

        this.deltaRemovalQueue = this.chain + ":delta_rm";

        this.consumerQueue = cargo<Message>((payload, cb) => {
            this.processMessages(payload).then(() => {
                cb();
            }).catch((err) => {
                hLog('NACK ALL', err.message);
                if (this.ch_ready) {
                    this.ch.nackAll();
                }
            });
        }, this.conf.prefetch.block);

        this.preIndexingQueue = queue((data: any, cb) => {
            if (this.ch_ready) {
                this.ch.sendToQueue(data.queue, data.content, {headers: data.headers});
                cb();
            } else {
                hLog('Channel is not ready!');
            }
        }, 1);

        this.api = new Api({
            rpc: this.rpc,
            signatureProvider: null,
            chainId: this.chainId,
            textDecoder: this.txDec,
            textEncoder: this.txEnc,
        });

        // this.allowedDynamicContracts.add('atomicassets');
        // this.allowedDynamicContracts.add('atomicmarket');
        // this.allowedDynamicContracts.add('atomictoolsx');
        // this.allowedDynamicContracts.add('atomicbridge');
        // this.allowedDynamicContracts.add('delphioracle');
        // this.allowedDynamicContracts.add('m.federation');
        // this.allowedDynamicContracts.add('pack.worlds');

        this.events.on('loader_ready', () => {
            this.mLoader.appendDynamicContracts(this.allowedDynamicContracts);
        });

        this.populateTableHandlers().catch(console.log);
    }

    async run(): Promise<void> {
        this.startReports();
        return undefined;
    }

    onIpcMessage(msg: any): void {
        switch (msg.event) {
            case 'initialize_abi': {
                this.abi = JSON.parse(msg.data);
                this.abieos.loadAbi("0", msg.data);
                const initialTypes = Serialize.createInitialTypes();
                this.types = Serialize.getTypesFromAbi(initialTypes, this.abi);
                this.abi.tables.map(table => this.tables.set(table.name, table.type));
                this.initConsumer();
                break;
            }
            case 'update_abi': {
                if (msg.abi) {
                    if (msg.abi.abi_hex) {
                        if (this.abieos.loadAbiHex(msg.abi.account, msg.abi.abi_hex)) {
                            this.setAbiVersion(msg.abi.account, msg.abi.block);
                        }
                        hLog(`Worker ${process.env.worker_id} updated the abi for ${msg.abi.account}`);
                    }
                }
                break;
            }
            case 'connect_ws': {
                this.allowStreaming = true;
                break;
            }
            case 'new_range': {
                break;
            }
            case 'update_pool_map': {
                this.dsPoolMap = msg.data;
                break;
            }
        }
    }

    assertQueues(): void {
        if (this.ch) {
            this.ch_ready = true;
            if (this.preIndexingQueue.paused) {
                this.preIndexingQueue.resume();
            }
            this.ch.on('close', () => {
                this.ch_ready = false;
                this.preIndexingQueue.pause();
            });
        }

        this.ch.assertQueue(this.deltaRemovalQueue, {durable: false, arguments: {"x-queue-version": 2}});

        // make sure the input queue is ready if the deserializer launches too early
        this.ch.assertQueue(process.env['worker_queue'], {durable: false, arguments: {"x-queue-version": 2}});

        if (process.env['live_mode'] === 'false') {
            for (let i = 0; i < this.conf.scaling.ds_queues; i++) {
                this.ch.assertQueue(this.chain + ":blocks:" + (i + 1), {durable: false, arguments: {"x-queue-version": 2}});
            }
        }

        let qIdx = 0;

        index_queues.forEach((q) => {
            qIdx = 0;
            let n = this.conf.scaling.indexing_queues;
            if (q.type === 'action' || q.type === 'delta') {
                n = this.conf.scaling.ad_idx_queues;
            } else if (q.type === 'dynamic-table') {
                n = this.conf.scaling.dyn_idx_queues;
            } else if (q.type === 'abi') {
                n = 1;
            }
            for (let i = 0; i < n; i++) {
                this.ch.assertQueue(q.name + ":" + (qIdx + 1), {durable: false, arguments: {"x-queue-version": 2}});
                qIdx++;
            }
        });

        // reload consumer only if ship abi is on cache
        if (this.abi) {
            this.initConsumer();
        }
    }

    sendDsCounterReport() {
        // send ds counters
        if (this.temp_delta_counter > 0) {
            process.send({
                event: 'ds_report',
                deltas: this.temp_delta_counter
            });
            this.temp_delta_counter = 0;
        }
    }

    startReports() {
        if (!this.monitoringLoop) {
            this.monitoringLoop = setInterval(() => {
                this.sendDsCounterReport();
            }, 1000);
        }
    }

    async processMessages(messages: Message[]) {
        await this.mLoader.parser.parseMessage(this, messages);
    }

    private initConsumer() {
        if (this.ch_ready) {
            this.ch.prefetch(this.conf.prefetch.block);
            this.ch.consume(process.env['worker_queue'], (data) => {
                this.consumerQueue.push(data).catch(console.log);
            });
            this.ch.on('drain', () => {
                this.waitToSend = false;
                while (this.backpressureQueue.length > 0) {
                    const msg = this.backpressureQueue.shift();
                    const status = this.controlledSendToQueue(msg.queue, msg.payload, msg.options);
                    if (!status) {
                        break;
                    }
                }
            });
        }
    }

    async processBlock(res, block, traces, deltas) {
        if (!res['this_block']) {
            // missing current block data
            hLog(res);
            return null;
        } else {
            let producer = '';
            let ts = '';
            const block_num = res['this_block']['block_num'];
            const block_id = res['this_block']['block_id'].toLowerCase();
            let block_ts = res['this_time'];
            let light_block;

            if (this.conf.indexer.fetch_block) {

                if (!block) {
                    return null;
                }

                producer = block['producer'];
                ts = block['timestamp'];
                block_ts = ts;

                let total_cpu = 0;
                let total_net = 0;

                const failedTrx = [];

                block.transactions.forEach((trx) => {

                    total_cpu += trx['cpu_usage_us'];
                    total_net += trx['net_usage_words'];

                    if (this.conf.features.failed_trx) {
                        switch (trx.status) {

                            // soft_fail: objectively failed (not executed), error handler executed
                            case 1: {
                                failedTrx.push({
                                    id: trx.trx[1],
                                    status: trx.status,
                                    cpu: trx.cpu_usage_us,
                                    net: trx.net_usage_words
                                });
                                break;
                            }

                            // hard_fail: objectively failed and error handler objectively failed thus no state change
                            case 2: {
                                failedTrx.push({
                                    id: trx.trx[1],
                                    status: trx.status,
                                    cpu: trx.cpu_usage_us,
                                    net: trx.net_usage_words
                                });
                                break;
                            }

                            // delayed: transaction delayed/deferred/scheduled for future execution
                            // case 3: {
                            //     hLog('delayed', block_num);
                            //     console.log(trx);
                            //     const unpackedTrx = this.api.deserializeTransaction(Buffer.from(trx.trx[1].packed_trx, 'hex'));
                            //     console.log(unpackedTrx);
                            //     break;
                            // }

                            // expired: transaction expired and storage space refunded to user
                            case 4: {
                                failedTrx.push({
                                    id: trx.trx[1],
                                    status: trx.status
                                });
                                break;
                            }
                        }
                    }
                });

                // submit failed trx
                if (failedTrx.length > 0) {
                    for (const tx of failedTrx) {
                        if (typeof tx.id === 'string') {
                            const payload = {
                                "@timestamp": ts,
                                "block_num": block_num,
                                trx_id: tx.id,
                                status: tx.status
                            };
                            await this.pushToIndexQueue(payload, 'trx_error');
                        }
                    }
                }

                light_block = {
                    '@timestamp': block['timestamp'],
                    block_num: res['this_block']['block_num'],
                    block_id: res['this_block']['block_id'].toLowerCase(),
                    producer: block['producer'],
                    new_producers: block['new_producers'],
                    schedule_version: block['schedule_version'],
                    cpu_usage: total_cpu,
                    net_usage: total_net
                };

                if (res['prev_block']) {
                    light_block.prev_id = res['prev_block']['block_id'].toLowerCase();
                }

                if (light_block.new_producers) {
                    process.send({
                        event: 'new_schedule',
                        block_num: light_block.block_num,
                        new_producers: light_block.new_producers,
                        live: process.env.live_mode
                    });
                }

                // stream light block
                if (this.allowStreaming) {
                    this.ch.publish('', this.chain + ':stream', Buffer.from(JSON.stringify(light_block)), {
                        headers: {
                            event: 'block',
                            blockNum: light_block.block_num
                        }
                    });
                }
            }

            // Process Delta Traces (must be done first to catch ABI updates)
            if (deltas && this.conf.indexer.process_deltas) {
                await this.processDeltas(deltas, block_num, block_ts, block_id);
            }

            // Process Action Traces
            let _traces = [];
            const onBlockTransactions = [];
            if (traces && this.conf.indexer.fetch_traces) {

                if (traces["valueForKeyPath"]) {
                    _traces = traces['valueForKeyPath'](".");
                } else {
                    _traces = traces;
                }

                if (_traces.length > 0 && this.conf.indexer.fetch_traces) {
                    for (const trace of _traces) {
                        if (trace[1] && trace[1].action_traces.length > 0) {
                            const inline_count = trace[1].action_traces.length;

                            // if (trace[1].failed_dtrx_trace) {
                            //     console.log(trace[1].failed_dtrx_trace[1]);
                            // }

                            let signatures = [];
                            try {
                                if (trace[1].partial[1].signatures) {
                                    signatures = trace[1].partial[1].signatures;
                                } else if (trace[1].partial[1].prunable_data) {
                                    if (trace[1].partial[1].prunable_data.prunable_data[1].signatures) {
                                        signatures = trace[1].partial[1].prunable_data.prunable_data[1].signatures;
                                    }
                                }
                                if (process.env['live_mode'] === 'true') {
                                    const trxId = trace[1].id.toLowerCase();
                                    onBlockTransactions.push(trxId);
                                    process.send({
                                        event: 'included_trx',
                                        block_num: light_block.block_num,
                                        trx_id: trxId,
                                        signatures: signatures,
                                        root_act: trace[1].action_traces[0][1].act
                                    });
                                }
                            } catch (e) {
                                signatures = [];
                            }

                            let filtered = false;
                            if (this.conf.indexer.max_inline && inline_count > this.conf.indexer.max_inline) {
                                trace[1].action_traces = trace[1].action_traces.slice(0, this.conf.indexer.max_inline);
                                filtered = true;
                                hLog(`${block_num} was filtered with ${inline_count} actions!`);
                            }
                            try {
                                trace[1].signatures = signatures;
                                this.routeToPool(trace[1], {
                                    block_num,
                                    block_id,
                                    producer,
                                    ts,
                                    inline_count,
                                    filtered,
                                    live: process.env['live_mode']
                                });
                            } catch (e) {
                                hLog(e);
                                hLog(block_num);
                                hLog(trace[1]);
                            }
                        }
                    }
                }
            }

            // Send light block to indexer
            if (this.conf.indexer.fetch_block) {
                await this.pushToBlocksQueue(light_block);
            }
            return {
                block_num: res['this_block']['block_num'],
                block_id: res['this_block']['block_id'],
                block_ts,
                trx_ids: onBlockTransactions,
                size: _traces.length
            };
        }
    }

    async pushToBlocksQueue(light_block: HyperionLightBlock) {
        if (!this.conf.indexer.disable_indexing) {
            const q = this.chain + ":index_blocks:" + (this.block_emit_idx);
            await this.preIndexingQueue.push({
                queue: q,
                content: bufferFromJson(light_block)
            });
            this.block_emit_idx++;
            if (this.block_emit_idx > this.conf.scaling.indexing_queues) {
                this.block_emit_idx = 1;
            }
        }
        this.local_block_count++;
    }

    routeToPool(trace, headers) {

        let first_action;
        if (trace['action_traces'][0] && trace['action_traces'][0].length === 2) {
            first_action = trace['action_traces'][0][1];

            // replace first action if the root is eosio.null::nonce
            if (first_action.act.account === this.conf.settings.sysio_alias + '.null' && first_action.act.name === 'nonce') {
                if (trace['action_traces'][1] && trace['action_traces'][1].length === 2) {
                    first_action = trace['action_traces'][1][1];
                }
            }

        } else {
            console.log('missing action_trace_v0');
            console.log(trace['action_traces']);
            console.log(trace);
            return false;
        }

        if (this.checkBlacklist(first_action.act)) {
            return false;
        }

        if (this.filters.action_whitelist.size > 0) {
            let allow = false;
            let depth = 0;
            for (const action of trace['action_traces']) {
                if (this.checkWhitelist(action[1].act)) {
                    allow = true;
                    // hLog(`Code: ${action[1].act.account} | Action: ${action[1].act.name} | Depth: ${depth}`);
                    break;
                }
                if (this.conf.whitelists.max_depth) {
                    if (depth >= this.conf.whitelists.max_depth) {
                        // hLog(`Max depth reached: ${depth} | Total: ${trace['action_traces'].length} actions`);
                        break;
                    }
                    depth++;
                }
            }
            if (!allow) {
                return false;
            }
        }

        let selected_q = 1;
        const _code = first_action.act.account;

        switch (this.conf.scaling.routing_mode) {
            case "heatmap": {
                if (this.dsPoolMap[_code]) {
                    const workers = this.dsPoolMap[_code][2];
                    for (const w of workers) {
                        if (typeof this.ds_pool_counters[_code] === 'undefined') {
                            selected_q = w;
                            this.ds_pool_counters[_code] = w;
                            break;
                        } else {
                            if (this.ds_pool_counters[_code] === workers[workers.length - 1]) {
                                this.ds_pool_counters[_code] = workers[0];
                                selected_q = w;
                                this.ds_pool_counters[_code] = w;
                                break;
                            } else {
                                if (this.ds_pool_counters[_code] === w) {
                                    continue;
                                }
                                if (w > this.ds_pool_counters[_code]) {
                                    selected_q = w;
                                    this.ds_pool_counters[_code] = w;
                                    break;
                                }
                            }
                        }
                    }
                }
                selected_q += 1;
                break;
            }
            case "round_robin": {
                this.lastSelectedWorker++;
                if (this.lastSelectedWorker === this.conf.scaling.ds_pool_size + 1) {
                    this.lastSelectedWorker = 1;
                }
                selected_q = this.lastSelectedWorker;
                break;
            }
            default: {
                hLog(`Invalid scaling.routing_mode option "${this.conf.scaling.routing_mode}". Exiting now!`);
                process.exit(1);
            }
        }

        const pool_queue = `${this.chain}:ds_pool:${selected_q}`;
        const payload = bufferFromJson(trace, true);

        if (!this.waitToSend) {
            if (this.ch_ready) {
                this.controlledSendToQueue(pool_queue, payload, {headers});
                return true;
            } else {
                return false;
            }
        } else {
            this.backpressureQueue.push({
                queue: pool_queue,
                payload: payload,
                options: {headers}
            });
            return false;
        }
    }

    controlledSendToQueue(pool_queue: string, payload: Buffer, options: Options.Publish): boolean {
        const enqueueResult = this.ch.sendToQueue(pool_queue, payload, options);
        if (!enqueueResult) {
            this.waitToSend = true;
        }
        return enqueueResult;
    }

    createSerialBuffer(inputArray) {
        return new Serialize.SerialBuffer({textEncoder: this.txEnc, textDecoder: this.txDec, array: inputArray});
    }

    async fetchAbiHexAtBlockElastic(contract_name, last_block, get_json) {
        try {
            const _includes = ["actions", "tables", "block"];
            if (get_json) {
                _includes.push("abi");
            } else {
                _includes.push("abi_hex");
            }
            const query = {
                bool: {
                    must: [
                        {term: {account: contract_name}},
                        {range: {block: {lte: last_block}}}
                    ]
                }
            };
            const queryResult: ApiResponse = await this.client.search({
                index: `${this.chain}-abi-*`,
                body: {
                    size: 1, query,
                    sort: [{block: {order: "desc"}}],
                    _source: {includes: _includes}
                }
            });
            const results = queryResult.body.hits.hits;
            if (results.length > 0) {
                // The next version is the first set strictly after the selected one. A version set in
                // `last_block` itself is the selected one, not the next.
                const nextRefResponse: ApiResponse = await this.client.search({
                    index: `${this.chain}-abi-*`,
                    body: {
                        size: 1,
                        query: {
                            bool: {
                                must: [
                                    {term: {account: contract_name}},
                                    {range: {block: {gt: results[0]._source.block}}}
                                ]
                            }
                        },
                        sort: [{block: {order: "asc"}}],
                        _source: {includes: ["block"]}
                    }
                });
                const nextRef = nextRefResponse.body.hits.hits;
                if (nextRef.length > 0) {
                    return {
                        valid_until: nextRef[0]._source.block,
                        ...results[0]._source
                    };
                }
                return results[0]._source;
            } else {
                return null;
            }
        } catch (e) {
            hLog(e);
            return null;
        }
    }

    registerAutoBlacklist(contract, field, type, block, valid_until) {
        const info = {field, type, block, valid_until};
        if (!info.valid_until) {
            info.valid_until = 0;
        }
        if (!this.autoBlacklist.has(contract)) {
            this.autoBlacklist.set(contract, [info]);
        } else {
            this.autoBlacklist.get(contract).push(info)
        }
    }

    async verifyLocalType(contract: string, type: string, block_num, field: string) {
        let abiStatus: boolean;
        let resultType: string;
        try {
            resultType = this.getAbiDataType(field, contract, type);
            abiStatus = true;
        } catch {
            abiStatus = false;
        }
        let savedAbi = null;
        let valid_until;
        let valid_from = block_num;
        if (!abiStatus) {
            savedAbi = await this.fetchAbiHexAtBlockElastic(contract, block_num, false);
            if (savedAbi) {
                if (savedAbi.valid_until) {
                    valid_until = savedAbi.valid_until;
                }
                if (savedAbi.block) {
                    valid_from = savedAbi.block;
                }
                if (savedAbi[field + 's'] && savedAbi[field + 's'].includes(type)) {
                    if (savedAbi.abi_hex) {
                        abiStatus = this.loadAbiHex(contract, savedAbi.block, savedAbi.abi_hex);
                    }
                    if (abiStatus) {
                        try {
                            resultType = this.getAbiDataType(field, contract, type);
                            abiStatus = true;
                            return [abiStatus, resultType];
                        } catch {
                            abiStatus = false;
                        }
                    }
                }
            }
            abiStatus = await this.loadCurrentAbiHex(contract);
            if (abiStatus === true) {
                try {
                    resultType = this.getAbiDataType(field, contract, type);
                    abiStatus = true;
                } catch (e) {
                    debugLog(`(abieos/current) >> ${e.message}`);
                    abiStatus = false;
                }
            }
        }

        if (!abiStatus && savedAbi) {
            this.registerAutoBlacklist(contract, field, type, valid_from, valid_until);
        }

        return [abiStatus, resultType, valid_from, valid_until];
    }

    /**
     * Whether verifyLocalType found no loadable ABI with `table` of `code` for the ABI version that covers `block`.
     */
    isTableAutoBlacklisted(code: string, table: string, block: number): boolean {
        const entries = this.autoBlacklist.get(code);
        if (!entries) {
            return false;
        }
        return entries.some(v => v.field === "table" && v.type === table && v.block <= block &&
            (v.valid_until > block || v.valid_until === 0));
    }

    async processContractRowNative(row, block) {

        // check dynamic blacklist
        if (this.isTableAutoBlacklisted(row.code, row.table, block)) {
            row['_blacklisted'] = true;
            return row;
        }

        const [_status, tableType, validFrom, validUntil] = await this.verifyLocalType(row['code'], row['table'], block, "table");
        if (_status) {
            let result;
            try {
                if (typeof row.value === 'string') {
                    result = this.abieos.hexToJson(row['code'], tableType, row.value);
                } else {
                    result = this.abieos.binToJson(row['code'], tableType, row.value);
                }
                row['data'] = result;
                delete row.value;
                return row;
            } catch (e) {
                debugLog(e);
            }
        }
        return await this.processContractRow(row, block, validFrom, validUntil);
    }

    /**
     * Decodes the value of a contract_row_kv delta with the struct of `table` in the ABI version saved at
     * `abiBlock`, the version the row's key was resolved with. abieos is reloaded with that version when it holds
     * another one or none (a cold cache after a restart). When that version does not load, the row stays
     * undecoded and the table is auto-blacklisted until the next version. Without `abiBlock` (no saved ABI, so
     * the key was resolved with the head ABI), abieos is moved off any saved version to the head ABI, and the
     * table is looked up as contract_row does.
     * @returns the decoded row, or null when it cannot be decoded with the selected ABI version
     */
    async decodeKvRowValue(code: string, table: string, value: string, block: number, abiBlock?: number): Promise<any> {
        if (this.isTableAutoBlacklisted(code, table, block)) {
            return null;
        }
        if (abiBlock === undefined || abiBlock === null) {
            if (this.abiVersions.has(code) && !(await this.loadCurrentAbiHex(code))) {
                return null;
            }
        } else if (this.abiVersions.get(code) !== abiBlock) {
            const saved = await this.fetchAbiHexAtBlockElastic(code, block, false);
            if (!saved || saved.block !== abiBlock || !saved.abi_hex) {
                return null;
            }
            if (!this.loadAbiHex(code, saved.block, saved.abi_hex)) {
                this.registerAutoBlacklist(code, "table", table, saved.block, saved.valid_until);
                return null;
            }
        }
        const [abiLoaded, tableType] = await this.verifyLocalType(code, table, block, "table");
        if (!abiLoaded) {
            return null;
        }
        return this.abieos.hexToJson(code, tableType, value);
    }

    /**
     * Resolves a contract_row_kv delta with the contract's ABI saved for `block_num`, or the head ABI when none is
     * saved: the table whose table_id matches, its key, and its value, all from that one ABI version. Sets
     * `table`, `kv_key`, `scope`, `primary_key` and `data` on `payload` as far as they resolve.
     */
    async resolveKvRow(payload, block_num: number) {
        let kvTable = null;
        let savedAbi = await this.fetchAbiHexAtBlockElastic(payload.code, block_num, true);
        if (!savedAbi) {
            savedAbi = await this.getAbiFromHeadBlock(payload.code);
        }
        if (savedAbi && savedAbi.abi) {
            const abiObj = typeof savedAbi.abi === 'string' ? JSON.parse(savedAbi.abi) : savedAbi.abi;
            if (abiObj.tables && payload.table_id !== undefined) {
                kvTable = abiObj.tables.find(t => t.table_id === payload.table_id) || null;
            }

            if (kvTable) {
                // Setting `table` is required for the *:accounts and other
                // table-routed handlers in processTableDelta() to fire.
                payload['table'] = kvTable.name;

                // Decode the full primary key — for scoped tables this is
                // [scope:8B BE][pk encoded] and the leading field will be
                // 'scope'. We expose the leading field as `primary_key` for
                // index compatibility with the legacy contract_row path.
                const keyHex = payload.key || '';
                if (keyHex.length > 0 && kvTable.key_names && kvTable.key_names.length > 0) {
                    try {
                        const keyData = this.decodeBEKey(keyHex, kvTable.key_names, kvTable.key_types);
                        payload['kv_key'] = keyData;
                        // For scoped tables key_names[0] === 'scope'; mirror
                        // it into payload.scope so handlers that index by
                        // scope (e.g. *:accounts → ES doc.scope) keep working
                        // identically to the legacy contract_row path.
                        if (kvTable.key_names[0] === 'scope' && keyData['scope'] !== undefined) {
                            payload['scope'] = String(keyData['scope']);
                            // primary_key is the next field after scope.
                            if (kvTable.key_names.length > 1) {
                                const pkField = kvTable.key_names[1];
                                if (keyData[pkField] !== undefined) {
                                    payload['primary_key'] = String(keyData[pkField]);
                                }
                            }
                        } else {
                            // Unscoped table: first field is the primary key.
                            const firstField = kvTable.key_names[0];
                            if (keyData[firstField] !== undefined) {
                                payload['primary_key'] = String(keyData[firstField]);
                            }
                        }
                    } catch (e) {
                        debugLog('BE key decode failed:', e);
                    }
                }

                // Deserialize value using the table's struct type. Stored
                // in `data` to match the legacy contract_row layout that
                // downstream handlers (e.g. *:accounts) read from.
                try {
                    const data = await this.decodeKvRowValue(payload.code, kvTable.name, payload.value, block_num,
                        savedAbi.block);
                    if (data) {
                        payload['data'] = data;
                        delete payload.value;
                    }
                } catch (e) {
                    debugLog('KV value deserialization failed:', e);
                }
            }
        }
    }

    async getAbiFromHeadBlock(code) {
        let _abi;
        try {
            _abi = (await this.rpc.get_abi(code)).abi;
        } catch (e) {
            hLog(e);
        }
        return {abi: _abi, valid_until: null, valid_from: null};
    }

    async getContractAtBlock(accountName: string, block_num: number, check_action?: string) {
        let savedAbi, abi;
        let abiBlock: number | undefined;
        savedAbi = await this.fetchAbiHexAtBlockElastic(accountName, block_num, true);
        if (savedAbi === null || (savedAbi.actions && !savedAbi.actions.includes(check_action))) {
            savedAbi = await this.getAbiFromHeadBlock(accountName);
            if (!savedAbi) return [null, null];
            abi = savedAbi.abi;
        } else {
            abiBlock = savedAbi.block;
            try {
                abi = JSON.parse(savedAbi.abi);
            } catch (e) {
                hLog(e);
                return [null, null];
            }
        }
        if (!abi) return [null, null];
        const initialTypes = Serialize.createInitialTypes();
        let types;
        try {
            types = Serialize.getTypesFromAbi(initialTypes, abi);
        } catch (e) {
            let remapped = false;
            for (const struct of abi.structs) {
                for (const field of struct.fields) {
                    if (abi_remapping[field.type]) {
                        field.type = abi_remapping[field.type];
                        remapped = true;
                    }
                }
            }
            if (remapped) {
                try {
                    types = Serialize.getTypesFromAbi(initialTypes, abi);
                } catch (e) {
                    hLog('failed after remapping abi');
                    hLog(accountName, block_num, check_action);
                    hLog(e);
                }
            } else {
                hLog(accountName, block_num);
                hLog(e);
            }
        }
        const actions = new Map();
        for (const {name, type} of abi.actions) {
            actions.set(name, Serialize.getType(types, type));
        }
        const result = {types, actions, tables: abi.tables};
        if (check_action) {
            if (actions.has(check_action)) {
                try {
                    if (this.abieos.loadAbi(accountName, JSON.stringify(abi))) {
                        this.setAbiVersion(accountName, abiBlock);
                    }
                } catch (e) {
                    hLog(e);
                }
            }
        }
        return [result, abi];
    }

    async getTableType(code, table, block) {
        let abi, contract, abi_tables;

        try {
            const r = await this.getContractAtBlock(code, block);
            if (r) {
                [contract, abi] = r;
            }
            if (contract && contract.tables) {
                abi_tables = contract.tables
            } else {
                return;
            }
        } catch (e) {
            hLog(e.message);
            return;
        }

        let this_table, type;
        for (let t of abi_tables) {
            if (t.name === table) {
                this_table = t;
                break;
            }
        }
        if (this_table) {
            type = this_table.type;
        } else {
            const currentABI = await this.getAbiFromHeadBlock(code);
            if (!currentABI) {
                return;
            }
            abi_tables = currentABI.abi.tables;
            for (let t of abi_tables) {
                if (t.name === table) {
                    this_table = t;
                    break;
                }
            }
            if (this_table) {
                type = this_table.type;
                const initialTypes = Serialize.createInitialTypes();
                contract.types = Serialize.getTypesFromAbi(initialTypes, currentABI.abi);
            } else {
                return;
            }
        }
        let cType = contract.types.get(type);
        if (!cType) {
            if (this.types.has(type)) {
                cType = this.types.get(type);
            } else {
                if (type === 'self_delegated_bandwidth') {
                    cType = contract.types.get('delegated_bandwidth')
                }
            }
            if (!cType) {
                hLog(code, block);
                hLog(`code:${code} | table:${table} | block:${block} | type:${type}`);
                hLog(Object.keys(contract));
                hLog(Object.keys(abi));
            }
        }
        return cType;
    }

    async processContractRow(row, block, validFrom, validUntil) {
        const row_sb = this.createSerialBuffer(Serialize.hexToUint8Array(row['value']));
        let error;
        try {
            const tableType: Type = await this.getTableType(row['code'], row['table'], block);
            if (tableType) {
                try {
                    row['data'] = tableType.deserialize(row_sb);
                    delete row.value;
                    return row;
                } catch (e) {
                    error = e.message;
                }
            }
        } catch (e) {
            hLog(e.message);
            error = e.message;
        }
        row['ds_error'] = true;
        process.send({
            event: 'ds_error',
            data: {
                type: 'delta_ds_error',
                block: block,
                valid_until: validUntil,
                code: row['code'],
                table: row['table'],
                message: error
            }
        });
        this.registerAutoBlacklist(row['code'], "table", row['table'], validFrom, validUntil);
        return row;
    }

    isAsync(fun) {
        return fun.constructor.name === 'AsyncFunction';
    }

    async processTableDelta(data) {

        if (data['table']) {
            data['primary_key'] = String(data['primary_key']);
            let allowIndex;
            let handled = false;

            const key = `${data.code}:${data.table}`;
            const key2 = `${data.code}:*`;
            const key3 = `*:${data.table}`;

            // strict code::table handlers
            if (this.tableHandlers[key]) {
                if (this.isAsync(this.tableHandlers[key])) {
                    await this.tableHandlers[key](data);
                } else {
                    this.tableHandlers[key](data);
                }
                handled = true;
            }

            // generic code handlers
            if (this.tableHandlers[key2]) {
                if (this.isAsync(this.tableHandlers[key2])) {
                    await this.tableHandlers[key2](data);
                } else {
                    this.tableHandlers[key2](data);
                }
                handled = true;
            }

            // generic table handlers
            if (this.tableHandlers[key3]) {
                if (this.isAsync(this.tableHandlers[key3])) {
                    await this.tableHandlers[key3](data);
                } else {
                    this.tableHandlers[key3](data);
                }
                handled = true;
            }

            if (!handled && this.conf.features.index_all_deltas) {
                allowIndex = true;
            } else {
                allowIndex = handled;
            }

            return allowIndex;
        }
    }

    pushToDeltaStreamingQueue(payload, jsonRow) {
        if (this.allowStreaming && this.conf.features.streaming.deltas) {
            this.ch.publish('', this.chain + ':stream', payload, {
                headers: {
                    event: 'delta',
                    code: jsonRow.code,
                    table: jsonRow.table,
                    scope: jsonRow.scope,
                    payer: jsonRow.payer
                }
            });
        }
    }

    addTablePrefix(table: string, data: any) {
        const prefixedOutput = {};
        Object.keys(data).forEach(value => {
            let _val = data[value];

            // check and convert variant types
            if (Array.isArray(data[value]) && data[value].length === 2) {
                if (typeof data[value][0] === 'string' && typeof data[value][1] === 'object') {
                    _val = data[value][1];
                    _val['@type'] = data[value][0];
                }
            }


            prefixedOutput[`${table}.${value}`] = _val;
        });
        return prefixedOutput;
    }

    pushToDynamicTableQueue(jsonRow) {
        if (this.allowedDynamicContracts.has(jsonRow.code)) {
            const doc = {
                '@timestamp': jsonRow['@timestamp'],
                table: jsonRow.table,
                scope: jsonRow.scope,
                primary_key: jsonRow.primary_key,
                payer: jsonRow.payer,
                block_num: jsonRow.block_num,
                block_id: jsonRow.block_id,
                fields: this.addTablePrefix(jsonRow.table, jsonRow.data)
            };
            this.preIndexingQueue.push({
                queue: this.chain + ":index_dynamic:" + (this.dyn_emit_idx),
                content: bufferFromJson(doc),
                headers: {
                    id: `${jsonRow.table}-${jsonRow.scope}-${jsonRow.primary_key}`,
                    code: jsonRow.code,
                    block_num: jsonRow.block_num,
                    present: jsonRow.present
                }
            }).catch(console.log);
            this.dyn_emit_idx++;
            if (this.dyn_emit_idx > this.conf.scaling.dyn_idx_queues) {
                this.dyn_emit_idx = 1;
            }
        }
    }

    async pushToDeltaQueue(bufferData: any, block_num) {
        const q = this.chain + ":index_deltas:" + (this.delta_emit_idx);
        await this.preIndexingQueue.push({
            queue: q,
            content: bufferData,
            headers: {block_num}
        });
        this.delta_emit_idx++;
        if (this.delta_emit_idx > this.conf.scaling.ad_idx_queues) {
            this.delta_emit_idx = 1;
        }
    }

    async pushToIndexQueue(data: any, type: string) {
        const q = this.chain + ":index_generic:" + (this.emit_idx);
        await this.preIndexingQueue.push({
            queue: q,
            content: bufferFromJson(data),
            headers: {type}
        });
        this.emit_idx++;
        if (this.emit_idx > this.conf.scaling.indexing_queues) {
            this.emit_idx = 1;
        }
    }

    private anyFromSender(gen_trx: any) {
        return this.chain + '::' + gen_trx.sender + '::*';
    }

    checkDeltaBlacklistForGenTrx(gen_trx) {
        if (this.filters.delta_blacklist.has(this.anyFromSender(gen_trx))) {
            return true;
        }
    }

    checkDeltaWhitelistForGenTrx(gen_trx) {
        if (this.filters.delta_whitelist.has(this.anyFromSender(gen_trx))) {
            return true;
        }
    }

    // Decode 8 big-endian bytes at offset to an EOSIO name string
    decodeEosioNameBE(buf: Buffer, offset: number): string {
        const charmap = '.12345abcdefghijklmnopqrstuvwxyz';
        const raw = buf.readBigUInt64BE(offset);
        let name = '';
        for (let i = 0; i < 13; i++) {
            if (i === 12) {
                name += charmap[Number(raw & 0x0Fn)];
            } else {
                const shift = BigInt(64 - 5 * (i + 1));
                name += charmap[Number((raw >> shift) & 0x1Fn)];
            }
        }
        // Strip trailing dots
        return name.replace(/\.+$/, '') || '.';
    }

    // Decode 8 big-endian bytes at offset to a wire-sysio slug_name spelling: up to 8 symbols of 6 bits, the first
    // in bits 42-47, ending at the first symbol 0. A symbol value past the alphabet renders as '\0', as in
    // fc::slug_name::to_string().
    decodeSlugNameBE(buf: Buffer, offset: number): string {
        const alphabet = '\0ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_';
        const raw = buf.readBigUInt64BE(offset);
        let spelling = '';
        for (let i = 0; i < 8; i++) {
            const symbol = Number((raw >> BigInt(42 - 6 * i)) & 0x3Fn);
            if (symbol === 0) {
                break;
            }
            spelling += symbol < alphabet.length ? alphabet[symbol] : alphabet[0];
        }
        return spelling;
    }

    // Decode big-endian KV key bytes using key_names/key_types from contract ABI.
    // Matches the encoding produced by CDT's be_key_stream:
    //   - Unsigned integers: big-endian
    //   - Signed integers: XOR sign bit then big-endian (sort-preserving)
    //   - Floats/doubles: IEEE 754 sign-magnitude to unsigned sortable transform
    //   - Strings/vectors: NUL-escape encoding (0x00 -> 0x00 0x01, terminated by 0x00 0x00)
    decodeBEKey(hexData: string, keyNames: string[], keyTypes: string[]): Record<string, any> {
        const buf = Buffer.from(hexData, 'hex');
        let offset = 0;
        const result: Record<string, any> = {};

        for (let i = 0; i < keyNames.length && offset < buf.length; i++) {
            const name = keyNames[i];
            const type = keyTypes[i];

            switch (type) {
                case 'bool':
                    result[name] = buf[offset] !== 0;
                    offset += 1; break;
                case 'uint8':
                    result[name] = buf[offset];
                    offset += 1; break;
                case 'int8': {
                    const v = buf[offset] ^ 0x80;
                    result[name] = v > 127 ? v - 256 : v;
                    offset += 1; break;
                }
                case 'uint16':
                    result[name] = buf.readUInt16BE(offset); offset += 2; break;
                case 'int16': {
                    const v = buf.readUInt16BE(offset) ^ 0x8000;
                    result[name] = v > 32767 ? v - 65536 : v;
                    offset += 2; break;
                }
                case 'uint32':
                    result[name] = buf.readUInt32BE(offset); offset += 4; break;
                case 'int32': {
                    const v = buf.readUInt32BE(offset) ^ 0x80000000;
                    result[name] = v > 2147483647 ? v - 4294967296 : v;
                    offset += 4; break;
                }
                case 'uint64':
                    result[name] = buf.readBigUInt64BE(offset).toString(); offset += 8; break;
                case 'int64': {
                    const raw = buf.readBigUInt64BE(offset) ^ (1n << 63n);
                    // Convert unsigned to signed
                    const signed = raw > 0x7FFFFFFFFFFFFFFFn ? raw - 0x10000000000000000n : raw;
                    result[name] = signed.toString();
                    offset += 8; break;
                }
                case 'name':
                    result[name] = this.decodeEosioNameBE(buf, offset); offset += 8; break;
                case 'slug_name':
                    result[name] = this.decodeSlugNameBE(buf, offset); offset += 8; break;
                case 'uint128': {
                    const hi = buf.readBigUInt64BE(offset);
                    const lo = buf.readBigUInt64BE(offset + 8);
                    result[name] = '0x' + hi.toString(16).padStart(16, '0') + lo.toString(16).padStart(16, '0');
                    offset += 16; break;
                }
                case 'int128': {
                    let hi = buf.readBigUInt64BE(offset);
                    const lo = buf.readBigUInt64BE(offset + 8);
                    hi ^= (1n << 63n); // reverse sign bit XOR
                    result[name] = '0x' + hi.toString(16).padStart(16, '0') + lo.toString(16).padStart(16, '0');
                    offset += 16; break;
                }
                case 'float32': case 'float': {
                    let bits = buf.readUInt32BE(offset);
                    if (bits & 0x80000000) bits ^= 0x80000000;
                    else bits = ~bits >>> 0;
                    const tmpBuf = Buffer.alloc(4);
                    tmpBuf.writeUInt32LE(bits);
                    result[name] = tmpBuf.readFloatLE(0);
                    offset += 4; break;
                }
                case 'float64': case 'double': {
                    let bits = buf.readBigUInt64BE(offset);
                    if (bits >> 63n) bits ^= (1n << 63n);
                    else bits = ~bits & 0xFFFFFFFFFFFFFFFFn;
                    const tmpBuf = Buffer.alloc(8);
                    tmpBuf.writeBigUInt64LE(bits);
                    result[name] = tmpBuf.readDoubleLE(0);
                    offset += 8; break;
                }
                case 'string': {
                    // NUL-escape decoding: 0x00 0x01 -> 0x00, terminated by 0x00 0x00
                    const bytes: number[] = [];
                    while (offset < buf.length) {
                        const c = buf[offset++];
                        if (c === 0) {
                            if (offset >= buf.length) break; // truncated
                            const next = buf[offset++];
                            if (next === 0) break; // terminator 0x00 0x00
                            // next === 0x01: escaped NUL
                            bytes.push(0);
                        } else {
                            bytes.push(c);
                        }
                    }
                    result[name] = Buffer.from(bytes).toString('utf8');
                    break;
                }
                default:
                    result[name] = buf.subarray(offset).toString('hex');
                    offset = buf.length; break;
            }
        }
        return result;
    }

    deltaStructHandlers = {

        "contract_row": async (payload, block_num, block_ts, row, block_id) => {

            if (this.conf.indexer.abi_scan_mode) {
                return false;
            }

            if (this.conf.features.index_all_deltas ||
                (payload.code === this.conf.settings.sysio_alias || payload.table === 'accounts')) {

                payload['@timestamp'] = block_ts;
                payload['present'] = row.present;
                payload['block_num'] = block_num;
                payload['block_id'] = block_id;

                // check delta blacklist chain::code::table
                if (this.checkDeltaBlacklist(payload)) {
                    return false;
                }

                // check delta whitelist chain::code::table
                if (this.filters.delta_whitelist.size > 0) {
                    if (!this.checkDeltaWhitelist(payload)) {
                        return false;
                    }
                }

                // decode contract data
                let jsonRow = await this.processContractRowNative(payload, block_num);

                if (jsonRow?.value && !jsonRow['_blacklisted']) {
                    debugLog(jsonRow);
                    debugLog('Delta DS failed ->>', jsonRow);
                    jsonRow = await this.processContractRowNative(payload, block_num - 1);
                    debugLog('Retry with previous ABI ->>', jsonRow);
                }

                if (jsonRow['_blacklisted']) {
                    delete jsonRow['_blacklisted'];
                }

                if (jsonRow && await this.processTableDelta(jsonRow)) {
                    if (!this.conf.indexer.disable_indexing && this.conf.features.index_deltas) {

                        this.pushToDynamicTableQueue(jsonRow);

                        // check for plugin handlers
                        await this.mLoader.processDeltaData(jsonRow);

                        const buff = bufferFromJson(jsonRow);
                        if (process.env['live_mode'] === 'true') {
                            this.pushToDeltaStreamingQueue(buff, jsonRow);
                        }

                        if (typeof row.present !== "undefined") {
                            if (row.present === 0 && !this.conf.indexer.disable_delta_rm) {
                                if (this.ch_ready) {
                                    this.ch.sendToQueue(this.deltaRemovalQueue, buff);
                                } else {
                                    hLog('Channel is not ready!');
                                }
                            } else {
                                await this.pushToDeltaQueue(buff, block_num);
                            }
                        }
                        this.temp_delta_counter++;
                    }
                }
            }
        },

        "account": async (account, block_num, block_ts) => {
            if (account['abi'] !== '') {
                try {
                    const abiHex = account['abi'];
                    const abiBin = new Uint8Array(Buffer.from(abiHex, 'hex'));
                    const initialTypes = Serialize.createInitialTypes();
                    const abiDefTypes: Type = Serialize.getTypesFromAbi(initialTypes, <Abi>AbiDefinitions).get('abi_def');
                    const abiObj = abiDefTypes.deserialize(this.createSerialBuffer(abiBin));
                    const jsonABIString = JSON.stringify(abiObj);
                    const abi_actions = abiObj.actions.map(a => a.name);
                    const abi_tables = abiObj.tables.map(t => t.name);
                    debugLog(`📝  New code for ${account['name']} at block ${block_num} with ${abi_actions.length} actions`);
                    const new_abi_object = {
                        '@timestamp': block_ts,
                        account: account['name'],
                        block: block_num,
                        abi: jsonABIString,
                        abi_hex: abiHex,
                        actions: abi_actions,
                        tables: abi_tables
                    };

                    debugLog(`[Worker ${process.env.worker_id}] read ${account['name']} ABI at block ${block_num}`);
                    const q = this.chain + ":index_abis:1";
                    await this.preIndexingQueue.push({queue: q, content: bufferFromJson(new_abi_object)});

                    // update locally cached abi
                    if (process.env['live_mode'] === 'true') {
                        hLog('Abi changed during live mode, updating local version...');
                        const abi_update_status = this.abieos.loadAbiHex(account['name'], abiHex);
                        if (abi_update_status) {
                            this.setAbiVersion(account['name'], block_num);
                        } else {
                            hLog(`Reload status: ${abi_update_status}`);
                        }
                    }

                    // clear dynamic blacklist after abi update
                    if (this.autoBlacklist.has(account['name'])) {
                        hLog(`${account['name']} ABI updated, clearing dynamic blacklist entries...`);
                        this.autoBlacklist.delete(account['name']);
                    }

                    process.send({
                        event: 'save_abi',
                        data: new_abi_object,
                        live_mode: process.env['live_mode'],
                        worker_id: process.env.worker_id
                    });

                } catch (e) {
                    hLog(`Failed to process ABI from ${account['name']} at ${block_num}: ${e.message}`);
                }
            } else {
                if (account.name === 'sysio') {
                    hLog(`---------- ${block_num} ----------------`);
                    hLog(account);
                }
            }
        },

        "permission_link": async (link, block_num, block_ts, row) => {
            if (!this.conf.indexer.abi_scan_mode && this.conf.indexer.process_deltas) {
                await this.pushToIndexQueue({
                    "@timestamp": block_ts,
                    block_num: block_num,
                    present: row.present,
                    account: link.account,
                    code: link.code,
                    action: link['message_type'],
                    permission: link['required_permission']
                }, 'permission_link');
            }
        },

        "permission": async (perm, block_num, block_ts, row) => {
            if (!this.conf.indexer.abi_scan_mode && this.conf.indexer.process_deltas) {

                if (perm.auth.accounts.length === 0) {
                    delete perm.auth.accounts;
                }

                if (perm.auth.keys.length === 0) {
                    delete perm.auth.keys;
                }

                if (perm.auth.waits.length === 0) {
                    delete perm.auth.waits;
                }

                await this.pushToIndexQueue({
                    block_num: block_num,
                    present: row.present,
                    ...perm
                }, 'permission');
            }
        },

        // "account_metadata": async (account_metadata, block_num, block_ts, row, block_id) => {
        //     console.log(account_metadata);
        //     if (account_metadata.code) {
        //         hLog(`new code hash ${account_metadata.code.code_hash} on ${account_metadata.name}`);
        //     }
        // },

        // Deferred Transactions
        "generated_transaction": async (generated_transaction: any, block_num, block_ts) => {
            if (!this.conf.indexer.abi_scan_mode && this.conf.indexer.process_deltas && this.conf.features.deferred_trx) {

                // check delta blacklist chain::code::table
                if (this.checkDeltaBlacklistForGenTrx(generated_transaction)) {
                    return false;
                }

                // check delta whitelist chain::code::table
                if (this.filters.delta_whitelist.size > 0) {
                    if (!this.checkDeltaWhitelistForGenTrx(generated_transaction)) {
                        return false;
                    }
                }

                const unpackedTrx = this.api.deserializeTransaction(Buffer.from(generated_transaction.packed_trx, 'hex'));
                for (const action of unpackedTrx.actions) {
                    const act_data = await this.deserializeActionAtBlockNative(action, block_num);
                    if (act_data) {
                        action.data = act_data;
                    }
                }

                const genTxPayload = {
                    '@timestamp': block_ts,
                    block_num: block_num,
                    sender: generated_transaction.sender,
                    sender_id: generated_transaction.sender_id,
                    payer: generated_transaction.payer,
                    trx_id: generated_transaction.trx_id.toLowerCase(),
                    actions: unpackedTrx.actions,
                    packed_trx: generated_transaction.packed_trx
                };

                await this.pushToIndexQueue(genTxPayload, 'generated_transaction');
            }
        },


        // Account resource updates
        "resource_limits": async (resource_limits, block_num, block_ts) => {
            if (!this.conf.indexer.abi_scan_mode && this.conf.indexer.process_deltas && this.conf.features.resource_limits) {
                const cpu = parseInt(resource_limits.cpu_weight);
                const net = parseInt(resource_limits.net_weight);
                await this.pushToIndexQueue({
                    block_num: block_num,
                    '@timestamp': block_ts,
                    owner: resource_limits.owner,
                    ram_bytes: parseInt(resource_limits.ram_bytes),
                    cpu_weight: cpu,
                    net_weight: net,
                    total_weight: cpu + net
                }, 'resource_limits');
            }
        },

        // "resource_limits_config": async (resource_limits_config, block_num, block_ts, row, block_id) => {
        //     console.log(resource_limits_config);
        // },

        // "resource_limits_state": async (resource_limits_state, block_num, block_ts, row, block_id) => {
        //     hLog(block_num, resource_limits_state);
        // },

        "resource_usage": async (resource_usage, block_num, block_ts) => {
            if (!this.conf.indexer.abi_scan_mode && this.conf.indexer.process_deltas && this.conf.features.resource_usage) {
                const net_used = parseInt(resource_usage.net_usage[1].consumed);
                const net_total = parseInt(resource_usage.net_usage[1].value_ex);
                let net_pct = 0.0;
                if (net_total > 0) {
                    net_pct = net_used / net_total;
                }

                const cpu_used = parseInt(resource_usage.cpu_usage[1].consumed);
                const cpu_total = parseInt(resource_usage.cpu_usage[1].value_ex);
                let cpu_pct = 0.0;
                if (cpu_total > 0) {
                    cpu_pct = cpu_used / cpu_total;
                }

                const payload = {
                    block_num: block_num,
                    '@timestamp': block_ts,
                    owner: resource_usage.owner,
                    net_used: net_used,
                    net_total: net_total,
                    net_pct: net_pct,
                    cpu_used: cpu_used,
                    cpu_total: cpu_total,
                    cpu_pct: cpu_pct,
                    ram: parseInt(resource_usage.ram_usage[1])
                }
                await this.pushToIndexQueue(payload, 'resource_usage');
            }
        },

        // Global Chain configuration update
        "global_property": async (global_property, block_num, block_ts) => {
            if (global_property.proposed_schedule.version !== 0) {
                hLog("Proposed Schedule version: " + global_property.proposed_schedule.version + " at block: " + global_property.proposed_schedule_block_num);
                try {
                    const payload = {
                        block_num: global_property.proposed_schedule_block_num,
                        '@timestamp': block_ts,
                        version: global_property.proposed_schedule.version,
                        producers: global_property.proposed_schedule.producers
                    };
                    payload.producers.forEach((producer: any) => {
                        producer.name = producer.producer_name;
                        delete producer.producer_name;
                        if (producer.authority[0] === 'block_signing_authority_v0') {
                            producer.authority = producer.authority[1];
                            producer.keys = producer.authority.keys.map((key: any) => {
                                return key.key;
                            });
                            delete producer.authority;
                        }
                    });
                    await this.pushToIndexQueue(payload, 'schedule');
                } catch (e) {
                    hLog("Failed to parse proposed schedule: " + e.message);
                }
            }
        },

        // Activated Protocol features
        // "protocol_state": async (protocol_state, block_num, block_ts, row, block_id) => {
        //     hLog(block_num, protocol_state);
        // },

        // Updated contracts
        // "code": async (code, block_num, block_ts, row, block_id) => {
        //     hLog(block_num, code);
        // },

        // Wire KV format=0 rows (raw_table, indexed_table, global). Keys are
        // big-endian encoded with structure from ABI key_names/key_types. Values
        // use standard ABI serialization (LE).
        // Format=1 rows (kv::table, multi_index) are handled by contract_row
        // via SHiP's legacy translation layer.
        "contract_row_kv": async (payload, block_num, block_ts, row, block_id) => {

            if (this.conf.indexer.abi_scan_mode) {
                return false;
            }

            // Wire-sysio PR #288 (table_id namespace isolation) replaced the legacy
            // `key_format` discriminator with a per-table `table_id` (uint16, DJB2
            // hash of the table name % 65536) computed at compile time by CDT and
            // emitted on every contract_row_kv_v0 SHiP delta. The new payload shape
            // is { code, payer, table_id, key, value } — no more `scope`, `table`,
            // or `key_format` fields. We resolve the table name by matching the
            // payload's table_id against table_def.table_id from the contract's ABI.

            if (this.conf.features.index_all_deltas ||
                (payload.code === this.conf.settings.sysio_alias)) {

                payload['@timestamp'] = block_ts;
                payload['present'] = row.present;
                payload['block_num'] = block_num;
                payload['block_id'] = block_id;

                try {
                    await this.resolveKvRow(payload, block_num);
                } catch (e) {
                    debugLog('KV ABI resolution failed:', e);
                }

                // Defaults for unresolved fields
                if (!payload['table']) payload['table'] = '';
                if (!payload['scope']) payload['scope'] = '';
                if (!payload['primary_key']) payload['primary_key'] = '';

                if (this.checkDeltaBlacklist(payload)) {
                    return false;
                }

                if (this.filters.delta_whitelist.size > 0) {
                    if (!this.checkDeltaWhitelist(payload)) {
                        return false;
                    }
                }

                if (await this.processTableDelta(payload)) {
                    if (!this.conf.indexer.disable_indexing && this.conf.features.index_deltas) {

                        await this.mLoader.processDeltaData(payload);

                        const buff = bufferFromJson(payload);
                        if (process.env['live_mode'] === 'true') {
                            this.pushToDeltaStreamingQueue(buff, payload);
                        }

                        if (typeof row.present !== "undefined") {
                            if (row.present === 1 || row.present === true) {
                                await this.pushToDeltaQueue(buff, block_num);
                            }
                        }
                        this.temp_delta_counter++;
                    }
                }
            }
        },

        // Wire KV secondary index deltas — not indexed (matches legacy behavior)
        "contract_index_kv": async (_payload, _block_num, _block_ts, _row, _block_id) => {
            return;
        },
    }

    async processDeltas(deltas, block_num, block_ts, block_id) {
        const deltaStruct = extractDeltaStruct(deltas);
        for (const key in deltaStruct) {
            if (this.deltaStructHandlers[key] && deltaStruct.hasOwnProperty(key)) {
                if (this.conf.indexer.abi_scan_mode && key !== 'account') {
                    continue;
                }
                if (deltaStruct[key].length > 0) {
                    for (const row of deltaStruct[key]) {
                        let data = this.deserializeNative(key, row.data);
                        if (!data) {
                            try {
                                data = this.types.get(key).deserialize(
                                    new Serialize.SerialBuffer({
                                        textEncoder: this.txEnc,
                                        textDecoder: this.txDec,
                                        array: Buffer.from(row.data, 'hex')
                                    }),
                                    new Serialize.SerializerState({
                                        bytesAsUint8Array: true
                                    }));
                            } catch (e) {
                                hLog(`Delta struct [${key}] deserialization error: ${e.message}`);
                                hLog(row.data);
                            }
                        }

                        if (data) {
                            try {
                                // convert present boolean to byte (for pre-2.1 compatibility)
                                if (row.present === true) {
                                    row.present = 1;
                                } else if (row.present === false) {
                                    row.present = 0;
                                }
                                await this.deltaStructHandlers[key](data[1], block_num, block_ts, row, block_id);
                            } catch (e) {
                                hLog(`Delta struct [${key}] processing error: ${e.message}`);
                                hLog(e);
                                hLog(data[1]);
                            }
                        }
                    }
                }
            }
        }
    }

    deserializeNative(datatype: string, array: any): any {
        if (this.abi) {
            try {
                if (typeof array === 'string') {
                    return this.abieos.hexToJson("0", datatype, array);
                } else {
                    return this.abieos.binToJson("0", datatype, array);
                }
            } catch (e) {
                hLog('deserializeNative >>', datatype, '>>', e.message);
            }
            return null;
        }
    }

    async deserializeActionAtBlockNative(action: Action, block_num: number): Promise<any> {
        const [status, actionType] = await this.verifyLocalType(action.account, action.name, block_num, "action");
        if (status) {
            try {
                return this.abieos.binToJson(action.account, actionType, Buffer.from(action.data, 'hex'));
            } catch (e) {
                debugLog(`deserializeActionAtBlockNative: ${e.message}`);
            }
        }
        return null;
    }

    async storeProposal(data) {
        const proposalDoc = {
            proposer: data['scope'],
            proposal_name: data['@approvals']['proposal_name'],
            requested_approvals: data['@approvals']['requested_approvals'],
            provided_approvals: data['@approvals']['provided_approvals'],
            executed: data.present === false || data.present === 0,
            primary_key: data['primary_key'],
            block_num: data['block_num']
        };
        if (!this.conf.indexer.disable_indexing) {
            const q = this.chain + ":index_table_proposals:" + (this.tbl_prop_emit_idx);
            await this.preIndexingQueue.push({
                queue: q,
                content: bufferFromJson(proposalDoc)
            });
            this.tbl_prop_emit_idx++;
            if (this.tbl_prop_emit_idx > (this.conf.scaling.indexing_queues)) {
                this.tbl_prop_emit_idx = 1;
            }
        }
    }

    async storeVoter(data) {
        if (data['@voters']) {
            const voterDoc: any = {
                "voter": data['payer'],
                "last_vote_weight": data['@voters']['last_vote_weight'],
                "is_proxy": data['@voters']['is_proxy'],
                "proxied_vote_weight": data['@voters']['proxied_vote_weight'],
                "staked": data['@voters']['staked'],
                "primary_key": data['primary_key'],
                "block_num": data['block_num']
            };
            if (data['@voters']['proxy']) {
                voterDoc.proxy = data['@voters']['proxy'];
            }
            if (data['@voters']['producers']) {
                voterDoc.producers = data['@voters']['producers'];
            }
            if (!this.conf.indexer.disable_indexing) {
                const q = this.chain + ":index_table_voters:" + (this.tbl_vote_emit_idx);
                await this.preIndexingQueue.push({
                    queue: q,
                    content: bufferFromJson(voterDoc)
                });
                this.tbl_vote_emit_idx++;
                if (this.tbl_vote_emit_idx > (this.conf.scaling.indexing_queues)) {
                    this.tbl_vote_emit_idx = 1;
                }
            }
        }
    }

    async storeAccount(data) {
        const accountDoc = {
            "code": data['code'],
            "scope": data['scope'],
            "block_num": data['block_num'],
            "present": data['present']
        };

        if (data['@accounts']) {
            accountDoc['amount'] = data['@accounts']['amount'];
            accountDoc['symbol'] = data['@accounts']['symbol'];
        }

        if (!this.conf.indexer.disable_indexing) {
            const q = this.chain + ":index_table_accounts:" + (this.tbl_acc_emit_idx);
            await this.preIndexingQueue.push({
                queue: q,
                content: bufferFromJson(accountDoc)
            });
            this.tbl_acc_emit_idx++;
            if (this.tbl_acc_emit_idx > (this.conf.scaling.indexing_queues)) {
                this.tbl_acc_emit_idx = 1;
            }
        }
    }

    private async populateTableHandlers() {
        const SYSIO_ALIAS = this.conf.settings.sysio_alias;
        this.tableHandlers[SYSIO_ALIAS + ':voters'] = (delta) => {
            delta['@voters'] = {};
            delta['@voters']['is_proxy'] = delta.data['is_proxy'];
            delete delta.data['is_proxy'];
            delete delta.data['owner'];
            if (delta.data['proxy'] !== "") {
                delta['@voters']['proxy'] = delta.data['proxy'];
            }
            delete delta.data['proxy'];
            if (delta.data['producers'].length > 0) {
                delta['@voters']['producers'] = delta.data['producers'];
            }
            delete delta.data['producers'];
            delta['@voters']['last_vote_weight'] = parseFloat(delta.data['last_vote_weight']);
            delete delta.data['last_vote_weight'];
            delta['@voters']['proxied_vote_weight'] = parseFloat(delta.data['proxied_vote_weight']);
            delete delta.data['proxied_vote_weight'];
            delta['@voters']['staked'] = parseFloat(delta.data['staked']);
            delete delta.data['staked'];
            if (this.conf.features.tables.voters) {
                this.storeVoter(delta);
            }
        };

        this.tableHandlers[SYSIO_ALIAS + ':global'] = (delta) => {
            delta['@global'] = delta['data'];
            delete delta['data'];
        };

        this.tableHandlers[SYSIO_ALIAS + ':producers'] = (delta) => {
            const data = delta['data'];
            if (data) {
                delta['@producers'] = {
                    total_votes: parseFloat(data['total_votes']),
                    is_active: data['is_active'],
                    unpaid_blocks: data['unpaid_blocks']
                };
                delete delta['data'];
            }
        };

        this.tableHandlers[SYSIO_ALIAS + ':userres'] = (delta) => {
            const data = delta['data'];
            if (data['net_weight'] && data['cpu_weight']) {
                const net = parseFloat(data['net_weight'].split(" ")[0]);
                const cpu = parseFloat(data['cpu_weight'].split(" ")[0]);
                delta['@userres'] = {
                    owner: data['owner'],
                    net_weight: net,
                    cpu_weight: cpu,
                    total_weight: parseFloat((net + cpu).toFixed(4)),
                    ram_bytes: parseInt(data['ram_bytes'])
                };
                delete delta['data'];
            }
        };

        this.tableHandlers[SYSIO_ALIAS + ':delband'] = (delta) => {
            const data = delta['data'];
            if (data['net_weight'] && data['cpu_weight']) {
                const net = parseFloat(data['net_weight'].split(" ")[0]);
                const cpu = parseFloat(data['cpu_weight'].split(" ")[0]);
                delta['@delband'] = {
                    from: data['from'],
                    to: data['to'],
                    net_weight: net,
                    cpu_weight: cpu,
                    total_weight: parseFloat((net + cpu).toFixed(4))
                };
                delete delta['data'];
            }
        };

        this.tableHandlers[SYSIO_ALIAS + '.msig:proposal'] = async (delta) => {
            // decode packed_transaction
            delta['@proposal'] = {
                proposal_name: delta['data']['proposal_name']
            };
            const trx = this.api.deserializeTransaction(Serialize.hexToUint8Array(delta.data['packed_transaction']));
            for (const action of trx.actions) {
                action['hex_data'] = action['data'];
                action['data'] = await this.deserializeActionAtBlockNative(action, delta.block_num);
            }
            delta['@proposal']['transaction'] = trx;
            delete delta['data'];
        };

        this.tableHandlers[SYSIO_ALIAS + '.msig:approvals'] = (delta) => {
            delta['@approvals'] = {
                proposal_name: delta['data']['proposal_name'],
                requested_approvals: delta['data']['requested_approvals'],
                provided_approvals: delta['data']['provided_approvals']
            };
            delete delta['data'];
            if (this.conf.features.tables.proposals) {
                this.storeProposal(delta);
            }
        };

        this.tableHandlers[SYSIO_ALIAS + '.msig:approvals2'] = (delta) => {
            delta['@approvals'] = {
                proposal_name: delta['data']['proposal_name'],
                requested_approvals: delta['data']['requested_approvals'].map((item) => {
                    return {actor: item.level.actor, permission: item.level.permission, time: item.time};
                }),
                provided_approvals: delta['data']['provided_approvals'].map((item) => {
                    return {actor: item.level.actor, permission: item.level.permission, time: item.time};
                })
            };
            if (this.conf.features.tables.proposals) {
                this.storeProposal(delta);
            }
        };

        this.tableHandlers['simpleassets:sassets'] = (delta) => {
            if (delta.data) {
                if (delta.data.mdata) {
                    delta['@sassets'] = {
                        mdata_hash: createHash('sha256')
                            .update(delta.data.mdata)
                            .digest()
                            .toString('hex'),
                        author: delta.data.author,
                        id: delta.data.id,
                        category: delta.data.category
                    }
                }
            }
        }

        this.tableHandlers['*:accounts'] = (delta) => {

            if (!delta.data) {
                // attempt forced deserialization
                if (delta.value.length === 32) {
                    try {
                        debugLog(`Attempting forced deserialization for ${delta['code']}::accounts`);
                        const sb = new Serialize.SerialBuffer({
                            textDecoder: new TextDecoder(),
                            textEncoder: new TextEncoder(),
                            array: Buffer.from(delta['value'], 'hex'),
                        });
                        delta['data'] = {
                            balance: sb.getAsset()
                        };
                    } catch (e) {
                        console.log(e);
                        hLog(`Forced accounts table deserialization failed on ${delta['code']}`);
                    }
                }
            }

            if (delta['data'] && typeof delta['data']['balance'] === 'string') {
                try {
                    const [amount, symbol] = delta['data']['balance'].split(" ");
                    delta['@accounts'] = {
                        amount: parseFloat(amount),
                        symbol: symbol
                    };
                    delete delta.data['balance'];
                } catch (e) {
                    hLog(delta);
                    hLog(e);
                }
            }

            if (this.conf.features.tables.accounts) {
                this.storeAccount(delta);
            }
        };
    }
}