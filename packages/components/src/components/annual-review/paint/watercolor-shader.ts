export const FULLSCREEN_VERTEX = `#version 300 es
in vec2 p;void main(){gl_Position=vec4(p,0,1);}`;

/**
 * One source, two programs. With `WASH` it lays a single puddle over what is
 * already on the paper and writes who painted each pixel; without it, it turns
 * the accumulated absorbance into light.
 */
const WATERCOLOR_FRAGMENT = `precision highp float;precision highp sampler2D;
uniform sampler2D St,Id;uniform vec2 S,off;uniform float U,sd,g,idx,dk;uniform vec4 a,b,c,e;uniform vec3 cam;uniform float clr;uniform vec3 paper;
#ifdef WASH
layout(location=0)out vec4 o;layout(location=1)out vec4 oi;
#else
out vec4 o;
#endif
float h1(vec2 p){vec3 q=fract(vec3(p.xyx)*.1031);q+=dot(q,q.yzx+33.33);return fract((q.x+q.y)*q.z);}
vec2 h2(vec2 p){vec3 q=fract(vec3(p.xyx)*vec3(.1031,.1030,.0973));q+=dot(q,q.yzx+33.33);return fract((q.xx+q.yz)*q.zy);}
float n(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*f*(f*(f*6.-15.)+10.);return mix(mix(h1(i),h1(i+vec2(1,0)),f.x),mix(h1(i+vec2(0,1)),h1(i+vec2(1,1)),f.x),f.y);}
const mat2 M=mat2(.8,.6,-.6,.8);
float fb(vec2 p,int k){float s=0.,a=.5,t=0.;for(int i=0;i<k;i++){s+=a*n(p);t+=a;p=M*p*2.03+7.1;a*=.5;}return s/t;}
/* Round little lobes: where the cauliflower edge comes from. */
float cell(vec2 p){vec2 i=floor(p),f=fract(p);float d=9.;for(int y=-1;y<=1;y++)for(int x=-1;x<=1;x++){vec2 g=vec2(x,y),r=g+h2(i+g)-f;d=min(d,dot(r,r));}return sqrt(d);}
float lobes(vec2 p){return .56*cell(p)+.28*cell(M*p*2.3+3.)+.16*cell(p*5.1+9.);}
/* Cold-pressed cotton paper. */
float tooth(vec2 s){vec2 q=s*190.;return .40*n(q*vec2(.8,1.2))+.34*n(M*q*1.9)+.26*n(q*3.9+3.);}
#ifdef WASH
void main(){vec2 f=gl_FragCoord.xy,s=(f-.5*S)/U;s.y=-s.y;vec2 s0=s;s=s*cam.z+cam.xy;ivec2 at=ivec2(f);
 vec4 was=texelFetch(St,at,0),wi=texelFetch(Id,at,0);o=was;oi=wi;vec3 A=was.xyz;float Q=was.w;
 vec2 w0=vec2(fb(s*2.1+sd,4),fb(s*2.1+sd+31.,4))-.5;
  vec2 p=s-a.xy;float R=a.z,k=e.w*97.;if(dot(p,p)>R*R*3.6)return;float pt=tooth(s0);
  float cs=cos(b.w),sn=sin(b.w);p=vec2(cs*p.x+sn*p.y,(-sn*p.x+cs*p.y)*c.w);
  vec2 q=s/R;                                        /* Measured in this wash's own size. */
  p+=w0*R*.75+(vec2(fb(q*1.6+k,4),fb(q*1.6+k+17.,4))-.5)*R*.95;
  float d=length(p)-R*.80;                           /* Below zero is under water. */
  float wet=smoothstep(.40,.66,fb(q*1.1+k+50.,3)+e.x*.22);   /* Which stretch of the edge has bled. */
  d-=R*.34*(.42-lobes(q*3.1+k+w0*2.))*mix(1.,.35,wet);
  d+=(n(s*95.+k)-.5)*.0036+(pt-.5)*.0045*mix(1.,2.4,step(.72,n(q*2.7+k)));
  d+=(1.-g)*R*(.75+.5*n(q*2.3+k));                    /* The water is still travelling outwards. */
  float hard=smoothstep(.0014,-.0014,d),soft=smoothstep(R*.30,-R*.34,d);soft*=soft;
  float in_=mix(hard,soft,wet);if(in_<.002)return;
  float D=max(-d,0.);
  /* Water moves to the edge and takes the pigment along. */
  float rim=exp(-D/(.0026*sqrt(cam.z)))*.95+exp(-D/(R*.035))*.34+exp(-D/(R*.17))*.20;
  float body=.22+1.15*pow(fb(q*1.5+k+8.,5),1.5)*(.55+.9*fb(q*.8+k+3.,3));
  /* Backrun: clean water dropped into half-dry pigment pushes it into a feathered ring. */
  float back=1.;
  for(int j=0;j<2;j++){float jf=float(j),k2=k+jf*37.;if(fract(e.y*(1.+jf*2.7))<.30+jf*.22)continue;
   vec2 bc=(h2(vec2(k2,2.))-.5)*R*1.15;vec2 v=s-a.xy-bc;float br=R*(.20+.24*h1(vec2(k2,5.)))*(1.-.35*jf);
   float th=atan(v.y,v.x);vec2 u2=normalize(v+1e-5);
   float rr=length(v)+(fb(u2*1.5+k2,3)-.5)*br*1.0+(cell(u2*3.2+k2)-.5)*br*.22;
   /* Fingers: long along the radius, dense around the ring. */
   vec2 uu=u2*vec2(1.);float rf=rr/br;
   float f1=n(uu*7.+k2+rf*.6),f2=n(uu*19.+k2+rf*.9),f3=n(uu*46.+k2+rf*1.6);
   float fg=f1*.40+f2*.36+f3*.24;float bd=(rf-1.)-(fg-.5)*.20-(n(uu*30.+k2+9.)-.5)*.05;
   float inn=smoothstep(.012,-.03,bd);
   float pale=mix(.50,1.02,smoothstep(-.72,-.03,bd+(fg-.5)*.42));       /* Deepens outwards, with fine radial threads. */
   float dark=1.+.75*exp(-max(bd,0.)/(.018+.05*fg))+.20*exp(-max(bd,0.)/.32);
   back*=mix(dark,pale,inn)*(1.+.34*exp(-abs(bd)/.028));}
  back=min(back,2.4);
  /* Trails creeping outwards. */
  float an=atan(p.y,p.x);float vein=n(vec2(an*22.+k,length(p)/R*3.2))*.6+n(vec2(an*55.+k,length(p)/R*7.))*.4;body*=1.+.34*(vein-.5)*smoothstep(R*.45,0.,D);
  float den=(body*back+rim*mix(1.,.12,wet))*in_;
  /* Two pigments that were never fully stirred. */
  float m=smoothstep(.36,.68,fb(q*1.35+k+70.,4)+(e.z-.5)*.35);
  float gr=1.+.85*(.5-pt)*mix(.6,1.2,m)+.30*(.5-n(s0*560.))*m;   /* Settles in the hollows of the paper. */
  den*=max(gr,.12)*a.w;
  vec3 pc=mix(b.xyz,c.xyz,m);
  /* Warm over cold turns to mud, so the further apart two colours are, the more the lower one is lifted and only a narrow rim overlaps. */
  vec3 un=A/max(Q,.001);float far=Q<.02?0.:smoothstep(.93,.70,dot(normalize(un+1e-4),normalize(pc+1e-4)));
  float lift=in_*mix(smoothstep(R*.05,R*.30,D)*mix(.86,.55,wet),smoothstep(0.,R*.09,D)*.985,far);o=vec4(A*(1.-lift)+den*pc,Q*(1.-lift)+den);if(in_>.42)oi=vec4(mod(idx,256.),floor(idx/256.),255.,255.)/255.;
  /* At night the pigment carries white and covers dark paper, thick in places and thin in others. */
  float thick=mix(.42,1.05,smoothstep(.15,.8,fract(e.w*7.3)+(e.x<.26?.5:0.)))*(.50+.85*fb(q*1.25+k+140.,4))*mix(1.,.80+.4*(1.-pt),.6);
  oi.a=mix(wi.a,clamp(max(thick,wi.a*.55),0.,1.),in_);}
#else
void main(){vec2 f=gl_FragCoord.xy+off,s=(f-.5*S)/U;s.y=-s.y;vec4 w=texelFetch(St,ivec2(f),0);vec3 A=w.xyz;float Q=w.w;
 /* A thin edge at night turns transparent, never chalky: it keeps the hue of the puddle it belongs to. */
 vec3 Ad=A/max(Q,.001)*max(Q,.5);
 float pt=tooth(s),lit=pt-tooth(s+vec2(.0016,-.0016));
 vec3 col=paper*(1.-.012*(pt-.5))*exp(-A)*(1.+lit*.055);
 if(dk>.5){float cv=texelFetch(Id,ivec2(f),0).a;
  vec3 night=paper*(1.+(pt-.5)*.34+lit*.55)*(.86+.34*fb(s*1.3+sd+5.,4));
  vec3 body=vec3(.90,.91,.90)*exp(-Ad*1.2)*(1.+lit*.22);
  col=mix(night,body,cv*.93*smoothstep(.0,.12,Q));}
 /* Pigment only: it lands on the page's own paper. */
 if(clr>.5){if(dk>.5){float cv=texelFetch(Id,ivec2(f),0).a*.93*smoothstep(.0,.12,Q);vec3 bd=vec3(.90,.91,.90)*exp(-Ad*1.2)*(1.+lit*.22);o=vec4(clamp(bd,0.,1.)*cv,cv);}
  else{vec3 t=clamp(exp(-A)*(1.+lit*.05*min(Q*3.,1.)),0.,1.);float al=1.-min(t.r,min(t.g,t.b));o=vec4(t-(1.-al),al);}return;}
 o=vec4(clamp(col,0.,1.),1);}
#endif
`;

export const WASH_FRAGMENT = `#version 300 es\n#define WASH\n${WATERCOLOR_FRAGMENT}`;
export const VIEW_FRAGMENT = `#version 300 es\n${WATERCOLOR_FRAGMENT}`;
