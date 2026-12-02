import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const hostContract = defineRpcContract({
  inspect: {
    input: z.object({ path: z.string().min(1), repo: z.string().min(1) }),
    output: z.object({ path: z.string() }),
  },
  scan: {
    input: z.object({ root: z.string().min(1) }),
    output: z.record(z.string(), z.string()),
  },
});
