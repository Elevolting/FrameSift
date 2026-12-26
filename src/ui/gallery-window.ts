export interface CardBounds {index:number;left:number;top:number;right:number;bottom:number}
export function galleryWindow(grid:HTMLElement,detach:(card:HTMLElement,index:number)=>void) {
  const mounted=new Map<number,HTMLElement>();
  let paint=0;
  let total=0;
  let create:((i:number)=>HTMLElement)|null=null;
  let columns=0;
  let tile=0;
  let row=0;
  let area:CardBounds[]=[];
  function draw():void {
    paint=0;
    if(!total || !create || !grid.clientWidth) return;
    const width=grid.clientWidth-24;
    const unit=parseInt(getComputedStyle(grid).getPropertyValue('--thumb'),10);
    const count=Math.max(1,Math.floor((width+12)/(unit+12)));
    const size=(width+12)/count;
    const step=Math.round(size)+(grid.id==='gallery-grid'?158:64);
    if(count!==columns || tile!==size || row!==step || area.length!==total){
      columns=count;tile=size;row=step;
      grid.style.height=Math.ceil(total/columns)*step+24+'px';
      grid.style.setProperty('--cell',size-14+'px');
      area=Array.from({length:total},(_,index)=>{
        const left=12+(index%columns)*tile;
        const top=12+Math.floor(index/columns)*row;
        return {index,left,top,right:left+tile-12,bottom:top+row-12};
      });
    }
    const y=-grid.getBoundingClientRect().top;
    const first=Math.max(0,Math.floor((y-700)/row)*columns);
    const last=Math.min(total,Math.ceil((y+innerHeight+700)/row)*columns);
    for(const [index,card] of mounted){
      if(index<first || index>=last){detach(card,index);card.remove();mounted.delete(index);}
    }
    for(let i=first;i<last;i++){
      const card=mounted.get(i)??create(i);
      const r=area[i]!;
      card.style.cssText=`position:absolute;left:${r.left}px;top:${r.top}px;width:${tile-12}px;height:${row-12}px`;
      if(!mounted.has(i)){mounted.set(i,card);grid.append(card);}
    }
  }
  function schedule():void {if(total&&!paint) paint=requestAnimationFrame(draw);}
  window.addEventListener('gallery-layout',schedule);
  const observer=new ResizeObserver(schedule);
  window.addEventListener('scroll',schedule,{passive:true});
  window.addEventListener('resize',schedule);
  grid.closest('#page-gallery')?.querySelector('#desk-scale')?.addEventListener('input',schedule);
  function reset():void{
    total=0;create=null;area=[];mounted.clear();
    observer.disconnect();
    grid.classList.remove('windowed');
    grid.style.removeProperty('height');
    grid.style.removeProperty('--cell');
  }
  function open(length:number,render:(index:number)=>HTMLElement):void{
    total=length;create=render;
    grid.classList.add('windowed');
    observer.observe(grid);
    draw();
  }
  return {open,reset,bounds:()=>total?area:null};
}
