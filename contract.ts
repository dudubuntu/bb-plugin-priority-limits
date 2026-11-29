import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const capacityContract = defineRpcContract({
  getCapacity: {
    input: z.null(),
    output: z.object({ availableParallelism: z.number().int().positive() }).strict(),
  },
});
