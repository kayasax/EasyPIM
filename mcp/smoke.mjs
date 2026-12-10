import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const c = new Client({ name: 't', version: '1' });
await c.connect(new StdioClientTransport({ command: 'node', args: ['server.mjs'] }));
console.log((await c.listTools()).tools.map((t) => t.name).join(','));
const call = async (name, args) => (await c.callTool({ name, arguments: args })).content[0].text;
console.log(await call('validate_config', { path: '../tests/validation.json' }));
console.log(await call('validate_config', { json: '{"AzureRoles":{"Policies":{"Reader":{"ActivationDuration":"8h"}}}}' }));
console.log(await call('summarize_config', { path: '../tests/validation.json' }));
console.log(await call('explain_mode', { name: '-initial' }));
await c.close();
