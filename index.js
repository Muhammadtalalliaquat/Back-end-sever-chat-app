import http from "node:http";
import express from "express";
import cors from "cors";
import morgan from "morgan";
import { config, corsOrigin } from "./config.js";
import { connectDB } from "./database/db.js";
import { requireAuth } from "./lib/auth.js";
import { errorHandler } from "./lib/http.js";
import authRoutes from "./routes/auth.js";
import userRoutes from "./routes/users.js";
import conversationRoutes from "./routes/conversations.js";
import setupSocket from "./routes/socket.js";
import fileRoutes from "./routes/files.js";
import { scheduleCleanup } from "./lib/cleanup.js";

const app = express();
app.set("trust proxy", 1);
app.use(cors({ origin: corsOrigin }));
// File bytes are streamed, so this route comes before the JSON body parser.
app.use("/api/files", fileRoutes);
app.use(express.json({ limit: "100kb" }));
app.use(morgan(config.isProd ? "combined" : "dev"));

app.get("/api/health", (req, res) => res.json({ ok: true }));
app.use("/api/auth", authRoutes);
app.use("/api/users", requireAuth, userRoutes);
app.use("/api/conversations", requireAuth, conversationRoutes);
app.use((req, res) => res.status(404).json({ error: "Not found" }));
app.use(errorHandler);

const server = http.createServer(app);

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(
      `Port ${config.port} is already in use. Another copy of the server is probably running: ` +
        `stop it, or set a different PORT in .env.`,
    );
  } else {
    console.error("Server failed to start:", err);
  }
  process.exit(1);
});

connectDB()
  .then(() => {
    setupSocket(server);
    scheduleCleanup();
    server.listen(config.port, () => console.log(`Server running on http://localhost:${config.port}`));
  })
  .catch((err) => {
    console.error("Could not connect to MongoDB. Check MONGODB_URI in .env and that your IP is allowed in Atlas Network Access.\n", err.message);
    process.exit(1);
  });
