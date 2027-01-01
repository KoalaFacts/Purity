// A display window owns a ring of elements. Frozen filters only remove or
// restore records in source order, so surviving nodes never need a move.
// Stage every new root before touching the old window or its subscriptions.
export function elementWindow(name: string) {
  return `function ${name}(state,items,start,end,previous,bottom,key,render,observe,release){
    const {entries,keys,keyToEntry,head=0}=state, count=entries.length;
    const delta=start-previous;
    if(previous>=0 && count && end-start===count && (delta===1 || delta===-1)){
      const forward=delta===1, index=forward?end-1:start, item=items[index];
      const slot=forward?head:(head||count)-1, old=entries[slot];
      const anchor=forward||count===1?bottom:entries[head];
      const id=key(item,index), row=render(item);
      keyToEntry.delete(keys[slot]);
      keyToEntry.set(id,row);
      entries[slot]=row;
      keys[slot]=id;
      state.head=forward?(slot+1)%count:slot;
      old.remove();
      release(old);
      anchor.before(row);
      observe(row);
      return;
    }
    const next=new globalThis.Map(), ordered=[], ids=[];
    for(let i=start;i<end;i++){
      const item=items[i], id=key(item,i), row=keyToEntry.get(id)??render(item);
      next.set(id,row);
      ordered.push(row);
      ids.push(id);
    }
    for(let i=0;i<count;i++)if(!next.has(keys[i])){
      entries[i].remove();
      release(entries[i]);
    }
    for(let i=ordered.length-1;i>=0;i--){
      const row=ordered[i];
      if(!keyToEntry.has(ids[i])){
        bottom.before(row);
        observe(row);
      }
      bottom=row;
    }
    state.head=0;
    state.entries=ordered;
    state.keys=ids;
    state.keyToEntry=next;
  }`;
}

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
