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

// Cache on globalThis so serverless invocations in the same container
// reuse one MongoClient instead of opening a new connection per request.
const cache = globalThis.__caresyncDb || (globalThis.__caresyncDb = {});
let client = cache.client || null;
let db = cache.db || null;
let useMongo = Boolean(cache.db);
let connectPromise = cache.connectPromise || null;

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
      // Unknown operator objects match nothing (injection defence).
      const known = ["$in", "$ne", "$regex", "$options", "$gte", "$lte", "$gt", "$lt"];
      if (Object.keys(cond).some((k) => k.startsWith("$") && !known.includes(k))) return false;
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

// Mirror the Mongo unique indexes in memory mode so duplicate/race
// behaviour is the same locally as in production.
const MEMORY_UNIQUE = {
  users: [["email"]],
  departments: [["slug"]],
  doctors: [["userId"]],
  slots: [["doctorId", "date", "startTime"]],
  wishlist: [["patientId", "doctorId"]],
  payments: [["transactionId"]],
};
function memoryDuplicate(name, arr, doc) {
  if (arr.some((d) => d._id === doc._id)) return true;
  for (const fields of MEMORY_UNIQUE[name] || []) {
    if (fields.some((f) => doc[f] === null || doc[f] === undefined)) continue;
    if (arr.some((d) => fields.every((f) => String(d[f]) === String(doc[f])))) return true;
  }
  if (name === "appointments" && ["Confirmed", "In-Progress", "Completed"].includes(doc.status)) {
    if (arr.some((d) => d.doctorId === doc.doctorId && d.date === doc.date &&
      d.startTime === doc.startTime && ["Confirmed", "In-Progress", "Completed"].includes(d.status))) return true;
  }
  return false;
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
      if (memoryDuplicate(name, arr, withId)) {
        const err = new Error("E11000 duplicate key error (in-memory unique index)");
        err.code = 11000;
        throw err;
      }
      arr.push(withId);
      return { insertedId: withId._id, doc: { ...withId } };
    },
    async insertMany(docs) {
      const inserted = [];
      for (const doc of docs) {
        const withId = { _id: doc._id || newId(), ...doc };
        if (memoryDuplicate(name, arr, withId)) continue; // duplicate-tolerant, like Mongo ordered:false
        arr.push(withId);
        inserted.push(withId);
      }
      return { insertedCount: inserted.length, docs: inserted };
    },
    async updateOne(filter, update) {
      const found = arr.find((d) => matches(d, filter));
      if (!found) return { modifiedCount: 0 };
      if (update.$set) {
        const { __proto__, constructor, prototype, ...safe } = update.$set;
        Object.assign(found, safe);
      }
      return { modifiedCount: 1 };
    },
    async updateMany(filter, update) {
      let modifiedCount = 0;
      for (const doc of arr) {
        if (matches(doc, filter)) {
          if (update.$set) {
            const { __proto__, constructor, prototype, ...safe } = update.$set;
            Object.assign(doc, safe);
          }
          modifiedCount++;
        }
      }
      return { modifiedCount };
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
      if (!inserted.length) return { insertedCount: 0, docs: inserted };
      try {
        await col.insertMany(inserted, { ordered: false });
      } catch (err) {
        // Duplicate-key races (concurrent seed / slot top-up) are fine:
        // the unique indexes kept the data correct. Anything else is real.
        if (err.code !== 11000 && !(err.writeErrors || []).every((e) => e.code === 11000)) throw err;
      }
      return { insertedCount: inserted.length, docs: inserted };
    },
    async updateOne(filter, update) {
      const res = await col.updateOne(filter, update);
      return { modifiedCount: res.modifiedCount };
    },
    async updateMany(filter, update) {
      const res = await col.updateMany(filter, update);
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

async function createIndexes() {
  // Unique indexes make seed/top-up/booking races safe in Mongo mode.
  const specs = [
    ["users", { email: 1 }, { unique: true }],
    ["departments", { slug: 1 }, { unique: true }],
    ["doctors", { userId: 1 }, { unique: true, partialFilterExpression: { userId: { $type: "string" } } }],
    ["slots", { doctorId: 1, date: 1, startTime: 1 }, { unique: true }],
    ["wishlist", { patientId: 1, doctorId: 1 }, { unique: true }],
    ["payments", { transactionId: 1 }, { unique: true }],
    // Double-booking backstop: one active confirmed appointment per
    // doctor/date/startTime, enforced by MongoDB itself.
    ["appointments", { doctorId: 1, date: 1, startTime: 1 },
      { unique: true, partialFilterExpression: { status: { $in: ["Confirmed", "In-Progress", "Completed"] } } }],
  ];
  for (const [name, keys, options] of specs) {
    try {
      await db.collection(name).createIndex(keys, options);
    } catch (err) {
      console.error(`[db] WARNING: could not create index on ${name} (${err.message}). Existing duplicate data may need cleanup.`);
    }
  }
}

async function connect() {
  if (connectPromise) return connectPromise;
  connectPromise = (async () => {
    const uri = (process.env.MONGODB_URI || "").trim();
    const production = process.env.NODE_ENV === "production";
    if (!uri) {
      useMongo = false;
      console.log("[db] MONGODB_URI not set - running in IN-MEMORY mode (data resets on restart)");
      if (production) {
        console.error("[db] *** WARNING: PRODUCTION WITHOUT MONGODB_URI - in-memory data is LOST between serverless instances. Set MONGODB_URI in the hosting dashboard. ***");
      }
      return;
    }
    if (uri.includes("<") || uri.includes(">")) {
      console.error("[db] *** WARNING: MONGODB_URI contains < > angle brackets - remove them around the password, or Atlas auth will fail. ***");
    }
    try {
      client = new MongoClient(uri, { serverSelectionTimeoutMS: 8000, maxPoolSize: 10 });
      await client.connect();
      db = client.db(process.env.MONGODB_DB_NAME || "caresync");
      useMongo = true;
      cache.client = client;
      cache.db = db;
      await createIndexes();
      console.log("[db] Connected to MongoDB");
    } catch (err) {
      useMongo = false;
      db = null;
      console.error(`[db] *** MongoDB connection FAILED (${err.message}) - falling back to IN-MEMORY mode. Data will NOT persist. Check the URI, password (no < > brackets), and Atlas Network Access IP whitelist. ***`);
    }
    console.log(`[db] Database mode: ${dbMode()}`);
  })();
  cache.connectPromise = connectPromise;
  return connectPromise;
}

module.exports = { connect, collection, newId, isMongo, dbMode, COLLECTIONS };
