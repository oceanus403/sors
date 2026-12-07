import "./top-level";
import { startInitialListing } from "./lib/discovery-data";

const hash = location.hash;
const path = hash.startsWith("#/") ? hash.slice(1).split("?")[0].replace(/\/$/, "") : "";
if (!path || path === "/markets/history") startInitialListing();
