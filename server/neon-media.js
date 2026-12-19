import aws4 from 'aws4';
import https from 'node:https';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';

// Only server-side requests. Never presign a browser URL, follow redirects,
// forward source headers or use credentials from the default AWS chain.
export function neonMedia(env = process.env) {
  if (env.CLIPVORO_NEON_MEDIA !== '1') return null;
  const { AWS_ENDPOINT_URL_S3: endpoint, AWS_REGION: region, CLIPVORO_MEDIA_BUCKET: bucket,
    AWS_ACCESS_KEY_ID: accessKeyId, AWS_SECRET_ACCESS_KEY: secretAccessKey } = env;
  const match = /^https:\/\/(br-[a-z0-9-]+\.storage\.c-\d+\.([a-z0-9-]+)\.aws\.neon\.tech)\/?$/.exec(endpoint);
  if (!match || match[2] !== region || !/^clipvoro-[a-z0-9-]{1,52}[a-z0-9]$/.test(bucket || '') ||
      !accessKeyId || !secretAccessKey) throw Error('Invalid Neon media configuration');
  const host = match[1];
  const digest = data=>createHash('sha256').update(data).digest('hex');

  async function request(method,key,{body,size,hash,anonymous=false}={}) {
    if (!/^[a-f0-9-]{36}$/.test(key)) throw Error('Invalid media key');
    const headers = {Host:host};
    if (body) Object.assign(headers,{'Content-Length':String(size),'Content-Type':'video/mp4','Cache-Control':'private, no-store'});
    const opts = {service:'s3',region,host,method,path:'/'+bucket+'/exports/'+key,headers};
    if (!anonymous) {
      headers['X-Amz-Content-Sha256']=hash || digest('');
      aws4.sign(opts,{accessKeyId,secretAccessKey});
    }
    const result = await new Promise((resolve,reject)=>{
      const req=https.request({...opts,signal:AbortSignal.timeout(60000)},resolve);
      req.on('error',()=>reject(Error('Media storage transport failed')));
      if (body) pipeline(body,req).catch(()=>reject(Error('Media upload interrupted')));
      else req.end();
    });
    const code=result.statusCode;
    if (anonymous || method!=='GET' || code!==200) {
      result.destroy();
      if (anonymous) return code;
      if ((method==='DELETE' && [204,200,404].includes(code)) || (method==='PUT' && code===200)) return;
      throw Error('Media storage '+method+' failed ('+code+')');
    }
    return result;
  }
  async function checkPrivate(){
    // Probe with disposable non-media bytes before sending any user data.
    const id=randomUUID(), bytes=Buffer.from('private');
    await request('PUT',id,{body:[bytes],size:bytes.length,hash:digest(bytes)});
    try {
      const status=await request('GET',id,{anonymous:true});
      if (![401,403,404].includes(status)) throw Error('Media bucket permits public reads');
      return status;
    } finally { await request('DELETE',id); }
  }
  return {
    checkPrivate,
    async upload(key,file,size){
      await checkPrivate();
      const hash=createHash('sha256');
      for await(const bytes of createReadStream(file)) hash.update(bytes);
      const sha256=hash.digest('hex');
      await request('PUT',key,{body:createReadStream(file),size,hash:sha256});
      return sha256;
    },
    async download(key,size){
      const stream=await request('GET',key);
      if (Number(stream.headers['content-length'])!==size) {
        stream.destroy();
        throw Error('Invalid stored size');
      }
      return stream;
    },
    remove:key=>request('DELETE',key)
  };
}
