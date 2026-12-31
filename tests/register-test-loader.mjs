import { install } from "undici";

install();
import { register } from "node:module";

register("./pi-test-loader.mjs", import.meta.url);
