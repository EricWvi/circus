import { z } from "zod";

export const sessionName = z.string().max(48).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/,
  "Use lowercase letters, digits and single hyphens between words.");
