// Only generated for stable unique keys and single-root rows. The two
// arrays share a ring head, so only the outgoing slot changes. Restore
// DOM order on demand for keyed fallback and disposal. Create first so
// a failed render leaves both indexes and the old window intact.
export function windowSlide(name: string) {
  return `function ${name}(state,items,start,end,previous,bottom,key,rows){
    const {entries,keys,keyToEntry,head}=state, count=entries.length;
    const delta=start-previous;
    if(previous>=0 && !state.initialOwner && count && end-start===count && (delta===1 || delta===-1)){
      const forward=delta===1, index=forward?end-1:start, item=items[index];
      const id=key(item,index);
      if(!keyToEntry.has(id)){
        const slot=forward?head||0:(head||count)-1;
        const old=entries[slot], anchor=forward||count===1?bottom:entries[head||0].nodes[0];
        const entry=rows.create(item,index-start);
        keyToEntry.delete(keys[slot]);
        keyToEntry.set(id,entry);
        entries[slot]=entry;
        keys[slot]=id;
        state.head=forward?(slot+1)%count:slot;
        old.nodes[0].remove();
        rows.release(old);
        anchor.before(entry.nodes[0]);
        return true;
      }
    }
    if(head!=null){
      const ordered=state.entries=[], ids=state.keys=[];
      for(let i=0;i<count;i++){
        const slot=(head+i)%count;
        (ordered[i]=entries[slot])._o=i+1;
        ids[i]=keys[slot];
      }
      state.head=void 0;
    }
    return false;
  }`;
}
