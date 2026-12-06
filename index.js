import "dotenv/config";
import cors from "cors";
import express from "express";
import championsRouter from "./routes/champions.js";
import championPortalRouter from "./routes/championPortal.js";
import usersRouter from "./routes/users.js";
import impersonationRouter from "./routes/impersonation.js";
import participantsRouter from "./routes/participants.js";
import biRouter from "./routes/bi.js";
import participantPortalRouter from "./routes/participantPortal.js";
import batchesRouter from "./routes/batches.js";
import classroomRouter from "./routes/classroom.js";
import championClassroomRouter from "./routes/championClassroom.js";

const app = express();

const allowedOrigins = (process.env.FRONTEND_ORIGINS || "http://localhost:5173")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

app.use(cors({ origin: allowedOrigins }));
app.use(express.json());

app.get("/health", (req, res) => {
  res.json({ status: "ok" });
});

app.use("/api/champions", championsRouter);
app.use("/api/me", championPortalRouter);
app.use("/api/users", usersRouter);
app.use("/api/impersonation", impersonationRouter);
app.use("/api/participants", participantsRouter);
app.use("/api/bi", biRouter);
app.use("/api/participant", participantPortalRouter);
app.use("/api/batches", batchesRouter);
app.use("/api/classroom", classroomRouter);
app.use("/api/champion/classroom", championClassroomRouter);

app.use((req, res) => {
  res.status(404).json({ error: "Not found." });
});

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: "Internal server error." });
});

const port = process.env.PORT || 8080;

app.listen(port, () => {
  console.log(`ann-mis-server listening on port ${port}`);
});
