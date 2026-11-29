import { availableParallelism } from "node:os";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { capacityContract } from "./contract.js";

export default experimental_defineHostEntry({
  contract: capacityContract,
  handlers: {
    getCapacity: () => ({ availableParallelism: Math.max(1, availableParallelism()) }),
  },
});
