import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { gzipSync } from 'node:zlib';

const origin = 'https://html-to-mp4-pi.vercel.app';
const allowedOrigins = [origin, 'https://chatgpt.com', 'https://chat.openai.com', 'https://claude.ai', 'https://claude.com'];
const annotations = {readOnlyHint:true, destructiveHint:false, idempotentHint:true, openWorldHint:false};
const reply = text => ({content:[{type:'text',text}]});

export default async function handler(req,res) {
  res.setHeader('Cache-Control','no-store');
  if (req.headers.origin && allowedOrigins.includes(req.headers.origin)) {
    res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'content-type, mcp-session-id, mcp-protocol-version');
    res.setHeader('Vary', 'Origin');
  }
  if (req.method === 'OPTIONS') {
    if (req.headers.origin && !allowedOrigins.includes(req.headers.origin)) {
      res.statusCode = 403;
      return res.end('Origin not allowed');
    }
    res.statusCode = 204;
    return res.end();
  }
  if(req.method !== 'POST'){
    res.setHeader('Allow','POST, OPTIONS');
    res.statusCode=405;
    return res.end('Streamable HTTP MCP: use POST.');
  }
  if(req.headers.origin && !allowedOrigins.includes(req.headers.origin)){
    res.statusCode=403;
    return res.end('Origin not allowed');
  }
  const server = new McpServer({name:'html-to-mp4',version:'1.0.0'});
  server.registerTool('open_video_player',{
    title:'Open video preview', annotations,
    description:'Open the browser player for a local video, standalone HTML animation or optional public HTTPS MP4/WebM URL. No private or signed URLs.',
    inputSchema:{url:z.string().url().max(2000).optional()}
  },({url})=>{
    if(url){
      const u=new URL(url);
      if(u.protocol!=='https:'||u.username||u.password||u.search||u.hash||!/[.](mp4|webm)$/i.test(u.pathname))
        return {...reply('Use a public HTTPS MP4/WebM file without credentials or query parameters.'),isError:true};
    }
    return reply(origin+'/#preview'+(url?'?video='+encodeURIComponent(url):''));
  });
  server.registerTool('prepare_video',{
    title:'Prepare HTML preview or export', annotations,
    description:'Make a link to preview or export trusted public standalone Canvas HTML. Never include secrets. The user reviews and runs the project in their browser. Supply audio separately in the converter. No server rendering.',
    inputSchema:{html:z.string().min(1).max(120000),mode:z.enum(['preview','export']).default('preview'),
      resolution:z.enum(['480','720','1080']).default('1080'),fps:z.enum(['30','60']).default('30'),aspectRatio:z.enum(['auto','9:16','16:9']).default('9:16')}
  },args=>{
    const data=gzipSync(JSON.stringify(args)).toString('base64url');
    if(data.length>24000)return {...reply('Project too large for a link. Open '+origin+' and select your Studio HTML and audio files.'),isError:true};
    return reply(origin+'/#project='+data);
  });
  server.registerTool('prepare_youtube_upload',{
    title:'Prepare YouTube upload',
    annotations,
    description:'Open the YouTube uploader with up to three recommended-first titles, a description, hashtags and tags. Use only public-safe metadata. The browser user connects YouTube, selects an MP4 and confirms upload. This tool does not authenticate, send files or publish.',
    inputSchema:{
      titles:z.array(z.string().min(1).max(100)).min(1).max(3),
      description:z.string().max(5000).default(''),
      hashtags:z.array(z.string().max(80)).max(20).default([]),
      tags:z.array(z.string().max(100)).max(40).default([])
    }
  },data=>{
    const json=JSON.stringify(data);
    const encoded=encodeURIComponent(json);
    if(json.length>12000||encoded.length>12000)
      return {...reply('Metadata is too long for a link. Open '+origin+'/#youtube and import the metadata file.'),isError:true};
    return reply(origin+'/#youtube?metadata='+encoded);
  });
  const transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true});
  res.once('close',()=>server.close().catch(()=>{}));
  await server.connect(transport);
  await transport.handleRequest(req,res,req.body);
}
