// One helper per strict client module. Inferred rows each have one root
// and a stable unique key. The runtime invalidates previous on source writes.
// Create before mutating either index so a throwing renderer can be retried.
// Leave the generic reconciler's order numbers untouched during scrolling,
// then restore them once before its next keyed diff.
export function windowSlide(name: string) {
  return `function ${name}(state,items,start,end,previous,bottom,key,rows){
    const {entries,keys,keyToEntry}=state, count=entries.length;
    const delta=start-previous;
    if(previous>=0 && !state.initialOwner && count && end-start===count && (delta===1 || delta===-1)){
      const forward=delta===1, index=forward?end-1:start, item=items[index];
      const id=key(item,index);
      if(!keyToEntry.has(id)){
        const entry=rows.create(item,index-start);
        const take=forward?'shift':'pop', put=forward?'push':'unshift';
        const old=entries[take]();
        keyToEntry.delete(keys[take]());
        keyToEntry.set(id,entry);
        entries[put](entry);
        keys[put](id);
        state.slid=true;
        old.nodes[0].remove();
        rows.release(old);
        (forward?bottom:entries[1]?.nodes[0]??bottom).before(entry.nodes[0]);
        return true;
      }
    }
    if(state.slid){
      for(let i=0;i<count;i++)entries[i]._o=i+1;
      state.slid=false;
    }
    return false;
  }`;
}
