import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

// The proto workspace builds the listener descriptors alongside enroll_pb,
// so use that exported entry to locate them in source and release builds.
const require = createRequire(import.meta.url);
const enroll = pathToFileURL(require.resolve("@circus/proto/circus/v1/enroll_pb"));
const descriptors: typeof import("../../../gen/ts/dist/circus/v1/listen_pb.js") =
  await import(new URL("listen_pb.js", enroll).href);

export const { ListenerService, PairRequestSchema, PairResponseSchema, RevokeRequestSchema, RevokeResponseSchema } = descriptors;
