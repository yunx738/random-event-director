// Project the actual draw. A visual roll never consumes another random number.
const tau = Math.PI * 2, { sin, cos } = Math;
function shape(n){
 const v=[],faces=[],ring=(m,i,y,s=1,offset=0)=>{let a=tau*i/m+offset;v.push([sin(a)*s,y,cos(a)*s])};
 if(n<=2){for(let j=0;j<n;j++){for(let i=0;i<36;i++)v.push([.93*cos(tau*i/36),.93*sin(tau*i/36),n===1?0:(j-.5)*.16]);faces.push(Array.from({length:36},(_,i)=>i+36*j))}}
 else if(n===4){v.push([0,-1.15,0]);for(let i=0;i<3;i++)ring(3,i,.62,1.14,.16);faces.push([1,2,3],[0,1,2],[0,2,3],[0,3,1])}
 else if(n===3||n===5||n===6||n%2===1){
 let m=Math.max(3,n-2);for(let j of [-1,1])for(let i=0;i<m;i++)ring(m,i,.71*j,1,Math.PI/m+.25);
 for(let i=0;i<m;i++){let a=(i+1)%m;faces.push([i,a,a+m,i+m])}if(n!==3)for(let j of [0,m])faces.push(Array.from({length:m},(_,i)=>j+i));
 }else if(n===8||n===20){
 let m=n===8?4:5;v.push([0,-1.14,0],[0,1.14,0]);for(let i=0;i<m;i++)ring(m,i,n===8?0:-.49,1,.24);
 if(n===20)for(let i=0;i<m;i++)ring(m,i,.49,1,.24+Math.PI/m);
 for(let i=0;i<m;i++){let j=2+i,k=2+(i+1)%m,h=n===8?0:m;faces.push([0,j,k],[1,j+h,k+h]);if(h)faces.push([j,k,j+h],[k,j+h,k+h])}
 }else if(n===12){
 for(let j of [-1,1])for(let i=0;i<5;i++)ring(5,i,.91*j,.655,j>0?Math.PI/5:0);
 for(let j of [-1,1])for(let i=0;i<5;i++)ring(5,i,.215*j,1.083,j>0?Math.PI/5:0);
 faces.push([0,1,2,3,4],[5,6,7,8,9]);for(let i=0;i<5;i++){let k=(i+1)%5;faces.push([i,k,10+k,15+i,10+i],[5+i,5+k,15+k,10+k,15+i])}
 }else{
 const h=1.16*(1-cos(Math.PI/(n/2)))/(1+cos(Math.PI/(n/2)));
 v.push([0,-1.16,0],[0,1.16,0]);for(let i=0;i<n;i++)ring(n,i,i%2?-h:h,1,.505);for(let i=0;i<n;i++)faces.push([i%2,2+(i+n-1)%n,2+i,2+(i+1)%n])
 }return {v,faces}
}
function rounded(c,points,k){
 const mix=(a,b,t)=>[a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t];let last=points.at(-1);
 c.beginPath();c.moveTo(...mix(last,points[0],.5));points.forEach((p,i)=>{let q=points[(i+1)%points.length];c.lineTo(...mix(p,last,k));c.quadraticCurveTo(p[0],p[1],...mix(p,q,k));last=p});c.closePath()
}
// Each throw starts from the last pose and turns about a different screen-space axis.
const poses=[
 {axis:[.62,-.78,.22],rest:[.02,-.01,-.21]},
 {axis:[-.88,.46,.28],rest:[.46,.36,.39]},
 {axis:[.32,.91,-.31],rest:[-.74,-.34,-.45]},
 {axis:[.78,.31,.58],rest:[.32,-.51,.24]},
 {axis:[-.42,-.83,-.39],rest:[-.56,.29,-.31]}
];
function project(v,progress,n,from,to){
 const a=poses[from].rest,b=poses[to].rest;
 const t=1-(1-progress)**2.7*(1+1.55*progress);
 const spin=tau*t,cs=cos(spin),sn=sin(spin);
 const lean=t*t*(3-2*t);
 let [pitch,yaw,bank]=a.map((x,i)=>x+(b[i]-x)*lean);
 pitch+=n===4?-.18:n%2||n===6?.34:.295;
 if(n===5){yaw+=.85;bank+=.39;pitch+=.17}if(n<3){pitch=.28+bank*.35;yaw=.1}
 const axis=poses[to].axis,[u,w,h]=axis.map(x=>x/Math.hypot(...axis));
 const size=n===4?54:62;
 const pts=v.map(([x,y,z])=>{
   const a=x*cos(yaw)+z*sin(yaw),b=z*cos(yaw)-x*sin(yaw);
   const d=y*cos(pitch)-b*sin(pitch),Z=b*cos(pitch)+y*sin(pitch);
   const X=a*cos(bank)-d*sin(bank),Y=a*sin(bank)+d*cos(bank);
   const k=(u*X+w*Y+h*Z)*(1-cs);
   return [size*(X*cs+(w*Z-h*Y)*sn+u*k),size*(Y*cs+(h*X-u*Z)*sn+w*k),Z*cs+(u*Y-w*X)*sn+h*k]
 });
 return {pts,spin}
}
function outline(pts,n){
 // Use a constant screen-space fillet so the silhouette stays soft when a facet rotates out of sight.
 return Array.from({length:80},(_,i)=>{
   const dx=cos(tau*i/80),dy=sin(tau*i/80),scores=pts.map(([x,y])=>x*dx+y*dy);
   const max=Math.max(...scores),k=n<3?.96:.82;
   let x=0,y=0,total=0;
   scores.forEach((s,j)=>{let a=Math.exp((s-max)/1.65);total+=a;x+=pts[j][0]*a;y+=pts[j][1]*a});
   return [k*x/total+dx*58*(1-k),k*y/total+dy*58*(1-k)]
 })
}
const PALETTES={
 cool:{
  haloEdge:'#428aff00',haloCenter:'#49bfff70',baseGlow:'#6deaffb0',
  rings:['#b1faffbc','#9cdeff85','#84e7ff4d'],
  beam0:'#4099ff00',beam1:'#86faff58',spark:'#c4ffff91',
  shellShadow:'#49bfff',shellFill:'#104a90bb',
  body:['#a1edffba','#409fe98f','#10458e96','#71edffcc'],
  faces:['#aefaff45','#5ce5ff3a','#0729633b','#1964c332'],
  faceStroke:'#c4f9ffbd',scan:'#b9f0ff25',
  fog:['#10396c','#104283db','#1b539500'],
  stroke:'#acf2ff',strokeGlow:'#66eaff',text:'#f1fdff',textGlow:'#3bcaff'
 },
 warm:{
  haloEdge:'#ff862c00',haloCenter:'#ff8e2670',baseGlow:'#ffc669b0',
  rings:['#ffe4a1bc','#ffd99085','#ffa75f5d'],
  beam0:'#ffb92e00',beam1:'#ffa44465',spark:'#fff7bbad',
  shellShadow:'#ffa234',shellFill:'#9b4819c9',
  body:['#ffffbcbd','#f895288e','#b94b1996','#ffb940cc'],
  faces:['#fff2a548','#ffbb6049','#58194955','#d3582332'],
  faceStroke:'#fff4c3dc',scan:'#fff5bc2e',
  fog:['#63251b','#913c1ce2','#b7481200'],
  stroke:'#ffe8a4',strokeGlow:'#ffad36',text:'#fffce7',textGlow:'#ffb836'
 },
 codex:{
  haloEdge:'#5c7d7800',haloCenter:'#d8c58e6e',baseGlow:'#d8c58e99',
  rings:['#efe3bfbc','#d5c89e85','#8eb0a65a'],
  beam0:'#5c7d7800',beam1:'#d8c58e4c',spark:'#f3e6be9a',
  shellShadow:'#d4bc7d',shellFill:'#243a3cc9',
  body:['#fff5d9bd','#a89a708e','#2c444596','#dfd1abcc'],
  faces:['#f7eed342','#d5c89e3c','#182b2e4d','#8eb0a630'],
  faceStroke:'#f3e6becc',scan:'#dfd1ab22',
  fog:['#162326','#223538e0','#2c444500'],
  stroke:'#f3e6be',strokeGlow:'#d4bc7d',text:'#fcf7e8',textGlow:'#d4bc7d'
 }
};
const resolvePalette=mode=>mode==='codex'?'codex':mode===true||mode==='warm'?'warm':'cool';
function render(n,from,to,progress,number,mini,die,palette=false){
 const p=PALETTES[resolvePalette(palette)];
 const {faces,v}=shape(n),{pts,spin}=project(v,progress,n,from,to);
 const shell=outline(pts,n),moving=progress>0&&progress<1;
 for(let tiny of [false,true]){
 const el=tiny?mini:die,c=el.getContext('2d');
 if(!c || c.isContextLost?.()) continue;
 const simple=Boolean(el.closest?.('[data-appearance="simple"]'));
 c.resetTransform();c.clearRect(0,0,el.width,el.height);c.translate(el.width/2,el.height*(tiny?.5:.445));let scale=tiny?.95:2;c.scale(scale,scale);c.lineCap='round';c.lineJoin='round';
 function halo(y,r,color){let g=c.createRadialGradient(0,y,0,0,y,r);g.addColorStop(0,color);g.addColorStop(1,p.haloEdge);c.fillStyle=g;c.fillRect(-r,y-r,2*r,2*r)}
 halo(0,114,p.haloCenter);
 if(!tiny){
 c.save();c.translate(0,98);c.scale(1,.17);halo(0,70,p.baseGlow);c.restore();
 for(let i=0;i<3;i++){c.beginPath();c.ellipse(0,98,33+i*11,5+i*2,0,0,tau);c.strokeStyle=p.rings[i];c.lineWidth=i===0?1.3:.85;c.setLineDash(i===1?[23,7,5,7]:[]);c.lineDashOffset=spin*84/tau;c.stroke()}c.setLineDash([]);
 let g=c.createLinearGradient(0,46,0,101);g.addColorStop(0,p.beam0);g.addColorStop(1,p.beam1);c.fillStyle=g;c.beginPath();c.moveTo(-52,43);c.lineTo(52,43);c.lineTo(18,98);c.lineTo(-18,98);c.fill();
 for(let i=0;i<16;i++){let x=sin(i*42)*43,y=92-(i*27+spin*48/tau)%48;c.fillStyle=p.spark;c.fillRect(x,y,1,i%3===1?3:1.4)}
 }
 rounded(c,shell,n<=2?.15:.29);c.shadowBlur=simple?0:(tiny?7:28);c.shadowColor=p.shellShadow;c.fillStyle=p.shellFill;c.fill();c.shadowBlur=0;
 c.save();c.clip();let g=c.createLinearGradient(-26,-66,15,75);g.addColorStop(0,p.body[0]);g.addColorStop(.32,p.body[1]);g.addColorStop(.64,p.body[2]);g.addColorStop(1,p.body[3]);c.fillStyle=g;c.fillRect(-90,-90,180,180);
 const polys=faces.map(f=>f.map(i=>pts[i])).map((p,index)=>({p,index,z:p.reduce((z,a)=>z+a[2],0)/p.length})).sort((a,b)=>a.z-b.z);
 for(let {p:poly,z,index} of polys){
   const f=Math.max(0,Math.min(1,.5+z*2.7));
   c.globalAlpha=(tiny?0:.17)+(tiny?1:.83)*f;
   rounded(c,poly,.19);c.fillStyle=p.faces[index%4];c.fill();
   c.strokeStyle=p.faceStroke;c.lineWidth=tiny?2.6:1.23;c.stroke()
 }
 c.globalAlpha=1;
 if(!tiny){c.fillStyle=p.scan;for(let y=-80;y<80;y+=3)c.fillRect(-80,y,160,.77)}
 let fog=c.createRadialGradient(0,0,4,0,0,tiny?55:48);fog.addColorStop(0,p.fog[0]);fog.addColorStop(.33,p.fog[1]);fog.addColorStop(1,p.fog[2]);c.fillStyle=fog;c.fillRect(-80,-80,160,160);c.restore();
 rounded(c,shell,.29);c.strokeStyle=p.stroke;c.lineWidth=tiny?3.3:1.85;c.shadowColor=p.strokeGlow;c.shadowBlur=simple?0:(tiny?3:9);c.stroke();c.shadowBlur=0;
  if(moving)c.globalAlpha=Math.max(0,1-progress*8,Math.min(1,(progress-.58)*3.85));
 c.fillStyle=p.text;c.textAlign='center';c.textBaseline='middle';c.font='500 '+(tiny?(number>=10?48:63):(number>=10?40:48))+'px Georgia';c.shadowColor=p.textGlow;c.shadowBlur=simple?0:9;c.fillText(number,0,-1);c.shadowBlur=0;c.globalAlpha=1
 }}


export function createDice(mini, die, reducedMotion) {
    const win = mini.ownerDocument.defaultView;
    let previous, pose = 0, frame = null;
    function cancel() {
        if (frame !== null) win.cancelAnimationFrame(frame);
        frame = null;
    }
    function redraw() {
        // An active roll will paint the next frame itself. Never roll again on resume.
        if (!previous || frame !== null) return;
        render(previous.faces, pose, pose, 1, previous.number, mini, die, previous.palette);
    }
    for (const canvas of [mini, die]) canvas.addEventListener('contextrestored', redraw);
    function update(owner, palette, count, event) {
        const key = resolvePalette(palette);
        const faces = event?.rollFaces || count || 10;
        const number = event?.rollNumber || '–';
        const id = event?.id;
        if (previous && previous.owner === owner && previous.palette === key &&
            previous.faces === faces && previous.number === number && previous.id === id) return;
        cancel();
        const animate = id && previous?.owner === owner && previous.id !== id && !reducedMotion.matches;
        previous = { owner, palette: key, faces, number, id };
        const from = pose;
        if (animate) pose = (pose + 1) % poses.length;
        const start = win.performance.now();
        function tick(now) {
            const t = animate ? Math.min(1, Math.max(0, (now - start) / 1220)) : 1;
            render(faces, from, pose, t, number, mini, die, key);
            frame = t < 1 ? win.requestAnimationFrame(tick) : null;
        }
        tick(start);
    }
    return { update, redraw, dispose() {
        cancel();
        for (const canvas of [mini, die]) canvas.removeEventListener('contextrestored', redraw);
    } };
}
