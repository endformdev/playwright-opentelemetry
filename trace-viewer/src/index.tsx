/* @refresh reload */
import { render } from "@solidjs/web";

import "@fontsource-variable/inter";
import "./index.css";
import App from "./App";
import { initErrorReporting } from "./errorReporting";

initErrorReporting();

const root = document.getElementById("root");

if (!root) {
	throw new Error("Root element not found");
}

render(() => <App />, root);
