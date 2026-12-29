// The caller proves strict field equality on an immutable snapshot. Discover
// ordering on the first requested scan, keeping only the direction and type.
// A second scan can partition unordered strings. Never coerce an unknown key.
export function equalityHelper(name: string): string {
  return `function ${name}(key,make){
    let order,kind,groups;
    return make((rows,q,test)=>{
      if(rows.length<64)return rows.filter(test);
      if(groups===null){
        const out=[];
        for(let i=0;i<rows.length;i++){
          const row=rows[i];
          if(test(row))out.push(row);
        }
        return out;
      }
      if(order!==void 0 && (typeof q!==kind || q!==q))return [];
      if(order){
        let lo=0,start;
        for(let upper=0;upper<2;upper++){
          let hi=rows.length;
          while(lo<hi){
            const mid=lo+((hi-lo)>>>1),k=key(rows[mid]);
            if((order>0?k<q:k>q) || (upper && k===q))lo=mid+1;
            else hi=mid;
          }
          if(!upper)start=lo;
        }
        return rows.slice(start,lo);
      }
      if(groups)return (groups[q]||[]).slice();
      const group=order===0,out=[];
      if(group)groups={__proto__:null};
      let size=0,prev;
      for(let i=0;i<rows.length;i++){
        const row=rows[i],k=key(row);
        if(k===q)out.push(row);
        if(groups===null)continue;
        if(group){
          const bucket=groups[k];
          if(bucket)bucket.push(row);
          else if(++size>8)groups=null;
          else groups[k]=[row];
        }else{
          if(!i){
            kind=typeof k;
            if(kind!=="string" && kind!=="number")groups=null;
          }
          if(typeof k!==kind || k!==k)groups=null;
          else if(i && order!==0 && k!==prev){
            const d=k<prev?-1:1;
            order=order===void 0 || order===d ? d : 0;
          }
          prev=k;
        }
      }
      order??=1;
      if(!order && (kind!=="string" || rows.length>32768))groups=null;
      return out;
    })
  }`;
}
