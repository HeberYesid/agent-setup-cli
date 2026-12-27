import process from "node:process";
process.on("exit", () => process.stderr.write("BENCH_RSS=" + process.resourceUsage().maxRSS + "\n"));
