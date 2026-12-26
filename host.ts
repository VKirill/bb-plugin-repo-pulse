import { experimental_defineHostEntry } from "@get-bb/plugin-sdk";
import { hostContract } from "./src/contracts/host";
import { checkoutHandlers } from "./src/modules/placement/host/checkout-handlers";
import { releaseHandlers } from "./src/modules/placement/host/release-handlers";

export { hostContract } from "./src/contracts/host";

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    ...checkoutHandlers,
    ...releaseHandlers,
  },
});
