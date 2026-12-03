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
const abiBlock = 5;
const rowBlock = 10;

/** The `accounts` table of sysio.token, as the wire-sysio ABI generator emits it. */
const tokenAbi = {
    version: "sysio::abi/1.2",
    types: [],
    structs: [{name: "account", base: "", fields: [{name: "balance", type: "asset"}]}],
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
const accountRowHex = "1027000000000000" + "0457495245000000";

/** Packs an ABI the way it reaches Hyperion in a SHiP `account` row. */
function packAbi(abi: object): string {
    const abiDef = Serialize.getTypesFromAbi(Serialize.createInitialTypes(), AbiDefinitions as any).get("abi_def");
    const buffer = new Serialize.SerialBuffer({textEncoder: new TextEncoder(), textDecoder: new TextDecoder()});
    abiDef.serialize(buffer, abi);
    return Buffer.from(buffer.asUint8Array()).toString("hex");
}

/**
 * A started deserializer worker with no connections and no sysio.token ABI in abieos. Its saved-ABI lookup returns
 * `abi` as set at `abiBlock` and counts its calls; the node has no ABI for the contract.
 */
function restartedWorker(abi: object) {
    const worker = Object.create(MainDSWorker.prototype);
    worker.abieos = Abieos.getInstance();
    worker.abieos.loadAbi("0", shipAbiStandIn);
    worker.autoBlacklist = new Map();
    worker.failedAbiMap = new Map();
    worker.savedAbiLookups = 0;
    worker.fetchAbiHexAtBlockElastic = async (contract: string, block: number) => {
        worker.savedAbiLookups++;
        if (contract !== tokenContract || block < abiBlock) {
            return null;
        }
        return {block: abiBlock, actions: [], tables: (abi as any).tables.map(t => t.name), abi_hex: packAbi(abi)};
    };
    worker.rpc = {getRawAbi: async () => ({abi: new Uint8Array()})};
    worker.abieos.deleteContract(tokenContract);
    return worker;
}

test("a restarted worker loads the saved ABI and decodes a KV row", async () => {
    const worker = restartedWorker(tokenAbi);
    assert.throws(() => worker.abieos.getTypeForTable(tokenContract, accountsTable));

    const data = await worker.decodeKvRowValue(tokenContract, accountsTable, accountRowHex, rowBlock);

    assert.deepEqual(data, {balance: "1.0000 WIRE"});
    assert.equal(worker.abieos.getTypeForTable(tokenContract, accountsTable), "account");
});

test("a KV row of a table no loadable ABI has stays undecoded, and later rows skip the lookup", async () => {
    const worker = restartedWorker({...tokenAbi, tables: []});

    assert.equal(await worker.decodeKvRowValue(tokenContract, accountsTable, accountRowHex, rowBlock), null);
    const lookups = worker.savedAbiLookups;
    assert.equal(await worker.decodeKvRowValue(tokenContract, accountsTable, accountRowHex, rowBlock + 1), null);
    assert.equal(worker.savedAbiLookups, lookups);
});

test("a restarted worker decodes a KV row with a slug_name field", async () => {
    const slugAbi = {
        ...tokenAbi,
        structs: [{
            name: "account",
            base: "",
            fields: [{name: "balance", type: "asset"}, {name: "chain_code", type: "slug_name"}]
        }]
    };
    const worker = restartedWorker(slugAbi);
    const ethHex = "0000000042150000"; // "ETH" as fc::slug_name packs it

    const data = await worker.decodeKvRowValue(tokenContract, accountsTable, accountRowHex + ethHex, rowBlock);

    assert.deepEqual(data, {balance: "1.0000 WIRE", chain_code: "ETH"});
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
