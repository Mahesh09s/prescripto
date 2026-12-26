import mongoose from "mongoose";

const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 5000;
const RECONNECT_INTERVAL_MS = 30000;

let listenersRegistered = false;
let reconnectTimer = null;

/** Returns true when Mongoose has an active connection to MongoDB. */
export const isDBConnected = () => mongoose.connection.readyState === 1;

const scheduleReconnect = () => {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;
    if (!isDBConnected()) {
      console.log("🔄 MongoDB: attempting background reconnect...");
      await connectDB(1);
    }
  }, RECONNECT_INTERVAL_MS);
  // Don't keep the Node process alive solely for this timer
  if (typeof reconnectTimer.unref === "function") reconnectTimer.unref();
};

const connectDB = async (attempt = 1) => {
  const rawUri = process.env.MONGO_URI;
  const uri = typeof rawUri === "string" ? rawUri.trim() : "";

  if (!uri) {
    console.error("❌ MONGO_URI is not defined in environment variables.");
    console.error("   Set MONGO_URI to a valid mongodb:// or mongodb+srv:// connection string.");
    return;
  }

  // Validate scheme before calling mongoose.connect (never print the URI value)
  if (!/^mongodb(\+srv)?:\/\//i.test(uri)) {
    const hints = [];
    if (/^["'].*["']$/.test(uri)) hints.push("remove surrounding quotes");
    if (/^MONGO_URI\s*=/i.test(uri)) hints.push("do not include the 'MONGO_URI=' prefix in the value");
    const hintText = hints.length ? ` Hint: ${hints.join(" and ")}.` : "";
    console.error(
      `❌ Invalid MONGO_URI configuration: expected connection string to start with "mongodb://" or "mongodb+srv://".${hintText}\n` +
      "   Server will continue running — API calls will return 503 until MONGO_URI is fixed and the service is redeployed."
    );
    return;
  }

  // Register lifecycle events once across the process lifetime
  if (!listenersRegistered) {
    listenersRegistered = true;
    mongoose.connection.on("connected", () => {
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      console.log(`✅ MongoDB Connected: ${mongoose.connection.host}`);
    });
    mongoose.connection.on("error", (err) => {
      console.error("❌ MongoDB error:", err.message);
    });
    mongoose.connection.on("disconnected", () => {
      console.warn("⚠️  MongoDB disconnected");
      scheduleReconnect();
    });
  }

  if (isDBConnected()) return;

  try {
    await mongoose.connect(uri, {
      // Raised from 8 s to accommodate Render cold-start + Atlas SSL handshake
      serverSelectionTimeoutMS: 15000,
      // Keep socket alive across Render's idle timeouts
      socketTimeoutMS: 45000,
      // Reconnect automatically on transient network drops
      heartbeatFrequencyMS: 10000,
    });
    // "connected" event above will log success
  } catch (error) {
    console.error(
      `❌ MongoDB connection attempt ${attempt}/${MAX_RETRIES} failed: ${error.message}`
    );

    if (attempt < MAX_RETRIES) {
      console.log(`🔄 Retrying in ${RETRY_DELAY_MS / 1000}s...`);
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
      return connectDB(attempt + 1);
    }

    // All retries exhausted — log clearly, keep server alive, and schedule periodic retry.
    // The requireDB middleware in server.js returns 503 immediately until DB reconnects.
    console.error(
      "❌ MongoDB: all retry attempts exhausted.\n" +
      "   Check MONGO_URI, Atlas Network Access (allow 0.0.0.0/0 for Render),\n" +
      "   and that the cluster is not paused.\n" +
      "   Server will continue running — API calls will return 503 until DB reconnects."
    );
    scheduleReconnect();
  }
};

export default connectDB;