import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import assert from 'node:assert/strict';
for(const key of ['','test-only']){
  const c=new Client({name:'automation',version:'1'});
  const transport=new StdioClientTransport({command:process.execPath,args:['mcp/server.mjs','web'],cwd:process.cwd(),env:{...process.env,YOUTUBE_UPLOAD_KEY:key}});
  await c.connect(transport);
  try{
    const names=(await c.listTools()).tools.map(tool=>tool.name);
    assert.deepEqual(names,key?['render_video','saved_youtube_channel','upload_private_video']:['render_video']);
    if(key){
      const response=await c.callTool({name:'upload_private_video',arguments:{file:'../README.md',episodeId:'test-episode',title:'t',channelId:'fake',description:'',tags:[],hashtags:[]}});
      assert.ok(response.isError);
      assert.match(response.content[0].text,/media folder/);
    }
    console.log('Verified MCP tools',names);
  }finally{await c.close()}
}
