// pm2 process file for production. Four instances in cluster mode on the
// 8-core VPS (scaling fix 2026-12-14: 2 workers saturated at ~70 req/s in
// the load test while 6 cores sat unreachable; 4 workers leave ~2 cores
// for Postgres/nginx/OS and each worker's V8 helper threads, and
// `pm2 reload` still restarts them one at a time so deploys cause no
// downtime). Memory: workers measured 0.56-1.06 GB under load, so
// 4 x max_memory_restart 1500M = 6 GB worst case of 24 GB. REQUIRES the
// Prisma connection_limit cap in src/lib/prisma.ts (4 workers x up to 2
// bundle contexts x 10 = 80 < Postgres max_connections 100); do not raise
// instances further without redoing that math.
module.exports = {
  apps: [
    {
      name: "workman-erp",
      cwd: __dirname,
      script: "node_modules/next/dist/bin/next",
      args: "start -p 3000",
      exec_mode: "cluster",
      instances: 4,
      kill_timeout: 8000,
      listen_timeout: 20000,
      max_memory_restart: "1500M",
      env: { NODE_ENV: "production" },
    },
  ],
};
