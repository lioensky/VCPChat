import ctypes as c, random, itertools, pathlib, hashlib, sys
p=pathlib.Path(__file__).with_name('lab.dll').resolve()
if hashlib.sha256(p.read_bytes()).hexdigest()!=sys.argv[1]: raise ValueError('hash')
d=c.CDLL(str(p)); u=c.c_uint64
r=random.Random(407); edges=[0,1,2,127,255,2**32,2**63-1,2**63,2**64-1]
for name,n,ref in [('pack',2,lambda a,b:256*a+b),('wide',2,lambda a,b:a^(b>>7)),('pick',2,max),('five',5,lambda a,b,c,d,e:a^(b>>1)^(c>>2)^(d>>3)^(e>>4))]:
 f=getattr(d,name); f.argtypes=[c.c_uint8 if name=='pack' else u]*n; f.restype=c.c_uint32 if name=='pack' else u
 rows=itertools.product(range(256),repeat=2) if name=='pack' else itertools.chain(itertools.product(edges,repeat=n),(tuple(r.getrandbits(64) for _ in range(n)) for j in range(10000)))
 for k,x in enumerate(rows,1):
  y=f(*x)
  if y!=ref(*x): raise ValueError((name,x,y,ref(*x)))
 print(name,k,'PASS')
