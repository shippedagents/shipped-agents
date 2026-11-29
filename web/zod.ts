import { z } from "zod";

// The page allows no eval, so zod parses without compiling its schemas to functions. Imported first, before any
// module builds a schema.
z.config({ jitless: true });
