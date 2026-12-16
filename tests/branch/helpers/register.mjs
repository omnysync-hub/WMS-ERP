/**
 * Preload entry: `node --import ./tests/branch/helpers/register.mjs --test tests/branch/`
 * Registers the mock/alias module hooks before any test file loads src/ code.
 */
import { register } from "node:module";

register("./mock-hooks.mjs", import.meta.url);
