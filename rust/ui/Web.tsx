import { mount, signal } from "nsh";
import { App } from "./App";

const serviceOrigin = signal("");
const serviceReady = signal(true);
const serviceError = signal("");

mount(() => <App serviceOrigin={serviceOrigin} serviceReady={serviceReady} serviceError={serviceError} />);
