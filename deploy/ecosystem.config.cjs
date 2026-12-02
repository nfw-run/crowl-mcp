// pm2 configuration: one process, run by a dedicated system user (`nfwmcp`, no shell, no sudo).
// The process reads its settings from the `.env` file in the project folder, through
// Node's own `--env-file`, so no secret is written in this file or in pm2's saved state.
const path = require("node:path");

module.exports = {
  apps: [
    {
      name: "nfw-audit-mcp",
      // The folder that holds package.json, dist/ and .env: this file's parent.
      cwd: path.resolve(__dirname, ".."),
      script: "dist/main.js",
      node_args: "--env-file=.env",
      // One process: the server is stateless, but the content copies and credential answers it keeps in memory are per process.
      instances: 1,
      exec_mode: "fork",
      autorestart: true,
      max_restarts: 10,
      min_uptime: "10s",
      restart_delay: 2000,
      // Let a call that is waiting on the dashboard (up to 120 seconds, `DEADLINE_MS`) finish before a reload stops the process.
      kill_timeout: 125000,
      max_memory_restart: "600M",
      // The server writes nothing to stdout or stderr in normal operation (see README.md, "Analytics and warnings"), and what
      // it does not write must not pile up on disk: stdout is /dev/null. stderr is a real file, because the only
      // thing that ever reaches it is a fatal error that stops the process at start (`main.ts`): a line or two,
      // never a request, a header or a query string, and without it a process that will not stay up leaves no trace.
      out_file: "/dev/null",
      error_file: path.resolve(__dirname, "..", "logs", "error.log"),
      merge_logs: true,
    },
  ],
};
