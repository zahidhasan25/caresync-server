// Data layer: real MongoDB when MONGODB_URI is set, otherwise an in-memory
// store with the same query surface, so the server runs locally before
// Atlas is configured. IDs are stored as strings in both modes.
const { MongoClient, ObjectId } = require("mongodb");

const COLLECTIONS = [
  "users",
  "doctors",
  "departments",
  "slots",
  "appointments",
  "payments",
  "wishlist",
  "tickets",
];

let client = null;
let db = null;
let useMongo = false;
let connectPromise = null;

const memory = Object.fromEntries(COLLECTIONS.map((name) => [name, []]));

function newId() {
  return new ObjectId().toHexString();
}

function isMongo() {
  return useMongo;
}

function dbMode() {
  return useMongo ? "mongodb" : "memory";
}

// Small matcher for the query shapes this app uses:
// equality, $in, $ne, $regex, $gte/$lte/$gt/$lt, $or.
function matches(doc, filter = {}) {
  return Object.entries(filter).every(([key, cond]) => {
    if (key === "$or") return cond.some((sub) => matches(doc, sub));
    const value = doc[key];
    if (cond && typeof cond === "object" && !(cond instanceof RegExp) && !Array.isArray(cond)) {
      if (cond.$in) return cond.$in.some((v) => String(v) === String(value));
      if (cond.$ne !== undefined) return String(value ?? "") !== String(cond.$ne ?? "");
      if (cond.$regex) {
        const re = cond.$regex instanceof RegExp ? cond.$regex : new RegExp(cond.$regex, cond.$options || "i");
        return re.test(String(value ?? ""));
      }
      if (cond.$gte !== undefined && !(value >= cond.$gte)) return false;
      if (cond.$lte !== undefined && !(value <= cond.$lte)) return false;
      if (cond.$gt !== undefined && !(value > cond.$gt)) return false;
      if (cond.$lt !== undefined && !(value < cond.$lt)) return false;
      return true;
    }
    if (cond instanceof RegExp) return cond.test(String(value ?? ""));
    return String(value ?? "") === String(cond ?? "");
  });
}

function applyOptions(docs, options = {}) {
  let out = [...docs];
  if (options.sort) {
    const entries = Object.entries(options.sort);
    out.sort((a, b) => {
      for (const [key, dir] of entries) {
        if (a[key] < b[key]) return -1 * dir;
        if (a[key] > b[key]) return 1 * dir;
      }
      return 0;
    });
  }
  if (options.skip) out = out.slice(options.skip);
  if (options.limit) out = out.slice(0, options.limit);
  return out;
}

function memoryCollection(name) {
  const arr = memory[name];
  return {
    async find(filter = {}, options = {}) {
      return applyOptions(arr.filter((d) => matches(d, filter)), options).map((d) => ({ ...d }));
    },
    async findOne(filter = {}) {
      const found = arr.find((d) => matches(d, filter));
      return found ? { ...found } : null;
    },
    async insertOne(doc) {
      const withId = { _id: doc._id || newId(), ...doc };
      arr.push(withId);
      return { insertedId: withId._id, doc: { ...withId } };
    },
    async insertMany(docs) {
      const inserted = docs.map((doc) => ({ _id: doc._id || newId(), ...doc }));
      arr.push(...inserted);
      return { insertedCount: inserted.length, docs: inserted };
    },
    async updateOne(filter, update) {
      const found = arr.find((d) => matches(d, filter));
      if (!found) return { modifiedCount: 0 };
      if (update.$set) Object.assign(found, update.$set);
      return { modifiedCount: 1 };
    },
    async deleteOne(filter) {
      const idx = arr.findIndex((d) => matches(d, filter));
      if (idx === -1) return { deletedCount: 0 };
      arr.splice(idx, 1);
      return { deletedCount: 1 };
    },
    async countDocuments(filter = {}) {
      return arr.filter((d) => matches(d, filter)).length;
    },
    async aggregate() {
      // Callers check isMongo() and compute the same result in JS for memory mode.
      throw new Error("aggregate is only available in MongoDB mode");
    },
  };
}

function mongoCollection(name) {
  const col = db.collection(name);
  return {
    async find(filter = {}, options = {}) {
      let cursor = col.find(filter);
      if (options.sort) cursor = cursor.sort(options.sort);
      if (options.skip) cursor = cursor.skip(options.skip); // Challenge 4: server-side pagination
      if (options.limit) cursor = cursor.limit(options.limit);
      return cursor.toArray();
    },
    async findOne(filter = {}) {
      return col.findOne(filter);
    },
    async insertOne(doc) {
      const withId = { _id: doc._id || newId(), ...doc };
      await col.insertOne(withId);
      return { insertedId: withId._id, doc: withId };
    },
    async insertMany(docs) {
      const inserted = docs.map((doc) => ({ _id: doc._id || newId(), ...doc }));
      if (inserted.length) await col.insertMany(inserted);
      return { insertedCount: inserted.length, docs: inserted };
    },
    async updateOne(filter, update) {
      const res = await col.updateOne(filter, update);
      return { modifiedCount: res.modifiedCount };
    },
    async deleteOne(filter) {
      const res = await col.deleteOne(filter);
      return { deletedCount: res.deletedCount };
    },
    async countDocuments(filter = {}) {
      return col.countDocuments(filter);
    },
    async aggregate(pipeline) {
      return col.aggregate(pipeline).toArray();
    },
  };
}

function collection(name) {
  if (!COLLECTIONS.includes(name)) throw new Error(`Unknown collection: ${name}`);
  return useMongo ? mongoCollection(name) : memoryCollection(name);
}

async function connect() {
  if (connectPromise) return connectPromise;
  connectPromise = (async () => {
    const uri = process.env.MONGODB_URI;
    if (!uri) {
      useMongo = false;
      console.log("[db] MONGODB_URI not set - running in IN-MEMORY mode (data resets on restart)");
      return;
    }
    try {
      client = new MongoClient(uri, { serverSelectionTimeoutMS: 8000 });
      await client.connect();
      db = client.db(process.env.MONGODB_DB_NAME || "caresync");
      useMongo = true;
      console.log("[db] Connected to MongoDB");
    } catch (err) {
      useMongo = false;
      console.error(`[db] MongoDB connection failed (${err.message}) - falling back to IN-MEMORY mode`);
    }
    console.log(`[db] Database mode: ${dbMode()}`);
  })();
  return connectPromise;
}

module.exports = { connect, collection, newId, isMongo, dbMode, COLLECTIONS };
