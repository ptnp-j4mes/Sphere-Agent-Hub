// Use the upstream server without its desktop installer, cloud relay, or
// index.ts Chrome pre-download / onboarding hooks.
import { server } from "@wonderwhy-er/desktop-commander/dist/server.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
await server.connect(new StdioServerTransport());
