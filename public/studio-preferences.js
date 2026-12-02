const KEY='joshbox-settings-v1';
export function readPreferences(storage,model,mode){
  try{
    const saved=JSON.parse(storage.getItem(KEY)||'{}')[model];
    if(!saved||saved.mode!==mode)return null;
    const result={};
    if(['landscape','portrait','square'].includes(saved.aspect))result.aspect=saved.aspect;
    for(const [key,min,max] of [['frames',5,362],['steps',1,100],['fps',1,60],['seed',0,2147483647]]){
      if(Number.isInteger(saved[key])&&saved[key]>=min&&saved[key]<=max)result[key]=saved[key];
    }
    if(typeof saved.randomize==='boolean')result.randomize=saved.randomize;
    return result;
  }catch{return null;}
}
export function savePreferences(storage,model,settings){
  try{const all=JSON.parse(storage.getItem(KEY)||'{}');all[model]=settings;all._selection={model,mode:settings.mode};storage.setItem(KEY,JSON.stringify(all));return true;}catch{return false;}
}
export function readSelection(storage){try{return JSON.parse(storage.getItem(KEY)||'{}')._selection||null;}catch{return null;}}
