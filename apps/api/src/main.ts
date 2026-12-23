
import { loadEnv } from "@kyapta/db";
import { createApp } from "./bootstrap.js";
import { loadConfig } from "./config.js";

loadEnv();

const config = loadConfig();
const app = await createApp(config);

const port = Number(process.env.PORT) || config.API_PORT;

await app.listen(port, "0.0.0.0");

console.log(`Kyapta API listening on port ${port}`);
