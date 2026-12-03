/**
 * contract_row_kv decoding in a deserializer worker that starts without the contract's ABI in abieos, as after a
 * restart. Run with `npm test`.
 */
import {after, before, test} from "node:test";
import assert from "node:assert/strict";
import {copyFileSync, mkdirSync, mkdtempSync, rmSync} from "fs";
import {tmpdir} from "os";
import {join} from "path";
import {Abieos} from "../addons/node-abieos";
import {Serialize} from "../addons/wirejs-native";
import {AbiDefinitions} from "../definitions/abi_def";

const repoRoot = join(__dirname, "..");
const exampleConfig = join("chains", "example.config.json");
const originalDir = process.cwd();
let workDir: string;
let MainDSWorker: typeof import("./deserializer").default;

/**
 * The worker modules read the chain config named by CONFIG_JSON and ./connections.json when they load, so they are
 * loaded from a scratch working directory holding copies of the repository's examples.
 */
before(async () => {
    workDir = mkdtempSync(join(tmpdir(), "hyperion-deserializer-test-"));
    mkdirSync(join(workDir, "chains"));
    copyFileSync(join(repoRoot, exampleConfig), join(workDir, exampleConfig));
    copyFileSync(join(repoRoot, "example-connections.json"), join(workDir, "connections.json"));
    process.env.CONFIG_JSON = exampleConfig;
    process.chdir(workDir);
    MainDSWorker = (await import("./deserializer")).default;
});

after(() => {
    process.chdir(originalDir);
    rmSync(workDir, {recursive: true, force: true});
});

const tokenContract = "sysio.token";
const accountsTable = "accounts";

/** The `accounts` table of sysio.token as the wire-sysio ABI generator emits it, with `account` as `fields`. */
function tokenAbi(fields: { name: string, type: string }[]) {
    return {
        version: "sysio::abi/1.2",
        types: [],
        structs: [{name: "account", base: "", fields}],
        actions: [],
        tables: [{
            name: accountsTable,
            index_type: "i64",
            key_names: ["scope", "sym_code"],
            key_types: ["name", "uint64"],
            type: "account",
            table_id: 25660,
            secondary_indexes: []
        }],
        ricardian_clauses: [],
        error_messages: [],
        abi_extensions: [],
        variants: []
    };
}

/** Stands in for the SHiP ABI that a worker loads as contract "0" on start (initialize_abi). */
const shipAbiStandIn = {
    version: "sysio::abi/1.1",
    types: [],
    structs: [],
    actions: [],
    tables: [],
    ricardian_clauses: [],
    error_messages: [],
    abi_extensions: [],
    variants: []
};

/** An `account` row holding 1.0000 WIRE: int64 amount 10000, then symbol precision 4 and code WIRE. */
const balanceRowHex = "1027000000000000" + "0457495245000000";
/** A row holding the uint32 42. */
const uint32RowHex = "2a000000";
/** An `accounts` key: scope alice, sym_code 1, each big-endian. */
const accountsKeyHex = "345c850000000000" + "0000000000000001";

/** Packs an ABI the way it reaches Hyperion in a SHiP `account` row. */
function packAbi(abi: object): string {
    const abiDef = Serialize.getTypesFromAbi(Serialize.createInitialTypes(), AbiDefinitions as any).get("abi_def");
    const buffer = new Serialize.SerialBuffer({textEncoder: new TextEncoder(), textDecoder: new TextDecoder()});
    abiDef.serialize(buffer, abi);
    return Buffer.from(buffer.asUint8Array()).toString("hex");
}

/** A saved ABI document as the `account` handler indexes it; `abi_hex` overrides the packed ABI. */
function savedAbi(block: number, abi: any, abi_hex?: string) {
    return {
        account: tokenContract,
        block,
        abi: JSON.stringify(abi),
        abi_hex: abi_hex ?? packAbi(abi),
        actions: [],
        tables: abi.tables.map(t => t.name)
    };
}

/**
 * Answers the two searches fetchAbiHexAtBlockElastic sends to the `<chain>-abi-*` index from `docs`, and counts
 * the searches that fetch a binary ABI.
 */
function abiIndex(docs: any[]) {
    const index = {
        binaryLookups: 0,
        async search({body}) {
            const [term, range] = body.query.bool.must;
            const bound = range.range.block;
            let hits = docs.filter(d => d.account === term.term.account &&
                (bound.lte === undefined || d.block <= bound.lte) &&
                (bound.gt === undefined || d.block > bound.gt) &&
                (bound.gte === undefined || d.block >= bound.gte));
            const descending = body.sort[0].block.order === "desc";
            hits = hits.sort((a, b) => descending ? b.block - a.block : a.block - b.block).slice(0, body.size);
            const includes: string[] = body._source.includes;
            if (includes.includes("abi_hex")) {
                index.binaryLookups++;
            }
            const source = d => Object.fromEntries(includes.filter(k => k in d).map(k => [k, d[k]]));
            return {body: {hits: {hits: hits.map(d => ({_source: source(d)}))}}};
        }
    };
    return index;
}

/**
 * A started deserializer worker with no connections and no sysio.token ABI in abieos, as after a restart. Its
 * saved ABIs are `docs`; the node has no ABI for the contract.
 */
function restartedWorker(docs: any[]) {
    const worker = Object.create(MainDSWorker.prototype);
    worker.chain = "test";
    worker.abieos = Abieos.getInstance();
    worker.abieos.loadAbi("0", shipAbiStandIn);
    worker.abieos.deleteContract(tokenContract);
    worker.autoBlacklist = new Map();
    worker.failedAbiMap = new Map();
    worker.abiVersions = new Map();
    worker.client = abiIndex(docs);
    worker.rpc = {getRawAbi: async () => ({abi: new Uint8Array()}), get_abi: async () => ({abi: undefined})};
    return worker;
}

/** A contract_row_kv payload of the `accounts` table. */
function accountsRow(value: string) {
    return {code: tokenContract, table_id: 25660, key: accountsKeyHex, value};
}

test("a restarted worker resolves a KV row with the ABI saved for its block", async () => {
    const worker = restartedWorker([savedAbi(5, tokenAbi([{name: "balance", type: "asset"}]))]);
    assert.throws(() => worker.abieos.getTypeForTable(tokenContract, accountsTable));

    const payload: any = accountsRow(balanceRowHex);
    await worker.resolveKvRow(payload, 10);

    assert.equal(payload.table, accountsTable);
    assert.equal(payload.scope, "alice");
    assert.equal(payload.primary_key, accountsKeyHex);
    assert.deepEqual(payload.data, {balance: "1.0000 WIRE"});
});

test("a replay across an ABI update decodes each KV row with the ABI of its block", async () => {
    const worker = restartedWorker([
        savedAbi(10, tokenAbi([{name: "original", type: "uint32"}])),
        savedAbi(20, tokenAbi([{name: "updated", type: "uint32"}]))
    ]);
    const decode = async (block: number) => {
        const payload: any = accountsRow(uint32RowHex);
        await worker.resolveKvRow(payload, block);
        return payload.data;
    };

    assert.deepEqual(await decode(15), {original: 42});
    assert.deepEqual(await decode(25), {updated: 42});
    assert.deepEqual(await decode(16), {original: 42});
});

test("KV rows in the activation block of an ABI that does not load look it up once, until the next ABI", async () => {
    const worker = restartedWorker([
        savedAbi(10, tokenAbi([{name: "original", type: "uint32"}])),
        savedAbi(20, tokenAbi([{name: "broken", type: "uint32"}]), "00"),
        savedAbi(30, tokenAbi([{name: "updated", type: "uint32"}]))
    ]);
    const decode = async (block: number) => {
        const payload: any = accountsRow(uint32RowHex);
        await worker.resolveKvRow(payload, block);
        return payload.data;
    };

    assert.equal(await decode(20), undefined);
    const lookups = worker.client.binaryLookups;
    assert.equal(await decode(20), undefined);
    assert.equal(await decode(29), undefined);
    assert.equal(worker.client.binaryLookups, lookups);
    assert.deepEqual(await decode(30), {updated: 42});
});

test("a restarted worker decodes a KV row with a slug_name field", async () => {
    const worker = restartedWorker([
        savedAbi(5, tokenAbi([{name: "balance", type: "asset"}, {name: "chain_code", type: "slug_name"}]))
    ]);
    const ethHex = "0000000042150000"; // "ETH" as fc::slug_name packs it

    const payload: any = accountsRow(balanceRowHex + ethHex);
    await worker.resolveKvRow(payload, 10);

    assert.deepEqual(payload.data, {balance: "1.0000 WIRE", chain_code: "ETH"});
});

test("KV rows whose keys share their first part keep distinct primary keys", async () => {
    // sysio.tokens chaintokens rows (ETH, WIRE) and (ETH, USDC); each slug_name key part is big-endian
    const tokensContract = "sysio.tokens";
    const chaintokensTableId = 33655;
    const abi = {
        ...tokenAbi([{name: "decimals", type: "uint8"}]),
        tables: [{
            name: "chaintokens",
            index_type: "i64",
            key_names: ["chain_code", "token_code"],
            key_types: ["slug_name", "slug_name"],
            type: "account",
            table_id: chaintokensTableId,
            secondary_indexes: []
        }]
    };
    const worker = restartedWorker([{...savedAbi(5, abi), account: tokensContract}]);
    const eth = "0000154200000000", wire = "00005c9485000000", usdc = "0000553103000000";
    const resolve = async (key: string) => {
        const payload: any = {code: tokensContract, table_id: chaintokensTableId, key, value: "08"};
        await worker.resolveKvRow(payload, 10);
        return payload;
    };

    const ethWire = await resolve(eth + wire);
    const ethUsdc = await resolve(eth + usdc);

    assert.deepEqual(ethWire.kv_key, {chain_code: "ETH", token_code: "WIRE"});
    assert.deepEqual(ethUsdc.kv_key, {chain_code: "ETH", token_code: "USDC"});
    assert.equal(ethWire.primary_key, eth + wire);
    assert.equal(ethUsdc.primary_key, eth + usdc);
    assert.deepEqual(ethWire.data, {decimals: 8});
});

test("a delta of a row with a 256- or 512-byte key gets a document id within the Elasticsearch limit", async () => {
    const {deltaDocumentId} = await import("../helpers/elastic-routes");
    const maxIdBytes = 512;
    // wire-sysio's default and hard maximum KV primary key sizes, in bytes
    const defaultMaxKey = "ab".repeat(256);
    const hardMaxKey = "ab".repeat(512);
    const worker = restartedWorker([]);
    const payload: any = {code: tokenContract, table_id: 1, key: defaultMaxKey, value: ""};
    await worker.resolveKvRow(payload, 123456789);
    const delta = {block_num: 123456789, code: payload.code, scope: "", table: "", primary_key: payload.primary_key};

    const id = deltaDocumentId(delta);

    assert.equal(delta.primary_key, defaultMaxKey);
    assert.ok(Buffer.byteLength(id) <= maxIdBytes, `${Buffer.byteLength(id)} bytes`);
    assert.ok(Buffer.byteLength(deltaDocumentId({...delta, primary_key: hardMaxKey})) <= maxIdBytes);
    assert.equal(deltaDocumentId({...delta}), id);
    assert.notEqual(deltaDocumentId({...delta, primary_key: "ab".repeat(255) + "ac"}), id);
});

test("a KV key decodes slug_name parts as fc::slug_name spells them", () => {
    const worker = Object.create(MainDSWorker.prototype);
    // sysio.opreg dellog key: chain_code ETH, account alice, ts_ms 7, log_id 9, each big-endian
    const key = "0000154200000000" + "345c850000000000" + "0000000000000007" + "0000000000000009";

    const decoded = worker.decodeBEKey(key, ["chain_code", "account", "ts_ms", "log_id"],
        ["slug_name", "name", "uint64", "uint64"]);

    assert.deepEqual(decoded, {chain_code: "ETH", account: "alice", ts_ms: "7", log_id: "9"});
});

test("a slug_name key with no canonical spelling renders as fc::slug_name renders it", () => {
    const worker = Object.create(MainDSWorker.prototype);
    const render = (hex: string) => worker.decodeSlugNameBE(Buffer.from(hex, "hex"), 0);

    assert.equal(render("0000040000000000"), "A");      // "A", then nothing: symbol 0 ends the spelling
    assert.equal(render("0000040080000000"), "A");      // a symbol after a symbol 0 is not read
    assert.equal(render("0000000000000001"), "");       // leading symbol slot empty
    assert.equal(render("0000a00000000000"), "\0");     // symbol value past the alphabet
});
