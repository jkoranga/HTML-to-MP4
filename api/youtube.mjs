import { put, get, del } from '@vercel/blob';
import { youtubeHandler } from '../lib/youtube.mjs';

export default youtubeHandler({env:process.env,storage:{put,get,del}});
