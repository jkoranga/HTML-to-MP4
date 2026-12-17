import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
const client=new Client({name:'smoke',version:'1'});
const [folder,html,audio]=process.argv.slice(2);
await client.connect(new StdioClientTransport({command:process.execPath,args:[fileURLToPath(new URL('server.mjs',import.meta.url)),folder],env:process.env}));
try {
 const result=await client.callTool({name:'render_video',arguments:{html,audio,resolution:'480'}},undefined,{timeout:180000});
 console.log(result.content[0].text);
 if(result.isError)process.exitCode=1;
} finally {await client.close()}
