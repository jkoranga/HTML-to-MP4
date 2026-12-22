import { put, get, del, list } from '@vercel/blob';
import { youtubeHandler } from '../lib/youtube.mjs';

export default youtubeHandler({env:process.env,storage:{put,get,del,list}});
