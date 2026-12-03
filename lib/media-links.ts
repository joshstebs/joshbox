const hex=/^[a-f0-9]{64}$/;
const encoder=new TextEncoder();
const maxSeconds=300;

function signingKey(){
  const key=process.env.JOSHBOX_MEDIA_LINK_KEY;
  return key&&hex.test(key)?crypto.subtle.importKey('raw',bytes(key),{name:'HMAC',hash:'SHA-256'},false,['sign','verify']):null;
}

function bytes(value:string){
  return Uint8Array.from(value.match(/../g)!,part=>parseInt(part,16));
}

function payload(owner:string,id:string,index:string,expires:number,download:boolean){
  return encoder.encode(JSON.stringify([owner,id,index,expires,download]));
}

export async function signMediaLink(owner:string,id:string,index:string){
  const key=signingKey();
  if(!key)return null;
  const expires=Math.floor(Date.now()/1000)+maxSeconds;
  const signed=await crypto.subtle.sign('HMAC',await key,payload(owner,id,index,expires,true));
  const sig=Array.from(new Uint8Array(signed),part=>part.toString(16).padStart(2,'0')).join('');
  return {url:'/api/media/'+encodeURIComponent(id)+'/'+index+'?'+new URLSearchParams({download:'1',expires:String(expires),sig}),expires};
}

export async function verifyMediaLink(query:URLSearchParams,owner:string,id:string,index:string){
  const raw=query.get('expires')??'',sig=query.get('sig')??'';
  if(!/^\d{1,12}$/.test(raw)||!hex.test(sig)||!query.has('download'))return false;
  const now=Math.floor(Date.now()/1000),expires=Number(raw);
  if(expires<=now||expires>now+maxSeconds)return false;
  const key=signingKey();
  return key?crypto.subtle.verify('HMAC',await key,bytes(sig),payload(owner,id,index,expires,true)):false;
}
