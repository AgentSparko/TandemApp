"""Offline, standard-library audit of the actual packaged call companions."""

import argparse
import hashlib
import json
import math
import struct
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ASSETS = ROOT/'chatd/companions'
CONTRACT = json.loads((ROOT/'dashboard/src/chat/companion-contract.json').read_text())
LIMITS = CONTRACT['limits']


def require(condition, detail):
    if not condition:
        raise ValueError(detail)


def image_dimensions(data):
    if data[:8] == b'\x89PNG\r\n\x1a\n':
        return struct.unpack_from('>2I',data,16)
    require(data[:2]==b'\xff\xd8' and data[-2:]==b'\xff\xd9','invalid embedded JPEG')
    pos = 2
    while pos < len(data):
        require(data[pos]==255,'JPEG marker missing')
        tag,length = struct.unpack_from('>BH',data,pos+1)
        if tag in (192,193,194):
            return struct.unpack_from('>HH',data,pos+5)[::-1]
        require(length>=2,'invalid JPEG segment')
        pos += 2+length
    raise ValueError('JPEG missing dimensions')


def check_lids(face, indices, deltas, cornea, pivots):
    """Test depth at the dome vertices against the skinned mesh in bind pose.

    Interpolate depth on the actual lid triangles, including the margin. A
    dark texture or an eye hidden behind the entire skull must not pass.
    """
    def covers(x, y, z, triangles):
        for a,b,c in triangles:
            if not (min(a[0],b[0],c[0]) <= x <= max(a[0],b[0],c[0])
                    and min(a[1],b[1],c[1]) <= y <= max(a[1],b[1],c[1])):
                continue
            dx,dy = x-a[0],y-a[1]
            bx,by = b[0]-a[0],b[1]-a[1]
            cx,cy = c[0]-a[0],c[1]-a[1]
            area = bx*cy-by*cx
            if abs(area)<1e-12:
                continue
            u,v = (dx*cy-dy*cx)/area,(dy*bx-dx*by)/area
            if min(u,v,1-u-v)>=-1e-6 and a[2]+u*(b[2]-a[2])+v*(c[2]-a[2])>z:
                return True
        return False

    for suffix in ('_L','_R'):
        x,y,z = pivots['Eye'+suffix]
        dome = [p for p in cornea if p[0]*x>0]
        require(dome,'missing cornea')
        radius = max(math.hypot(a-x,b-y) for a,b,_ in dome)
        upper = deltas['eyeBlinkUpper'+suffix]
        lower = deltas['eyeBlinkLower'+suffix]
        shut = [tuple(a+b+c for a,b,c in zip(p,u,l)) for p,u,l in zip(face,upper,lower)]
        local = [tri for tri in zip(*[iter(indices)]*3)
                 if any(0.8*radius>abs(face[i][0]-x) and face[i][2]>z-.035 for i in tri)]
        opened = [[face[i] for i in tri] for tri in local]
        closed = [[shut[i] for i in tri] for tri in local]
        samples = [p for p in dome if math.hypot(p[0]-x,p[1]-y)<.7*radius]
        require(len(samples)>=24,'insufficient cornea detail')
        require(not any(covers(*p,opened) for p in samples),'lid obstructs resting eye '+suffix)
        require(all(covers(*p,closed) for p in samples),'blink exposes cornea '+suffix)


def inspect_glb(name,raw):
    require(len(raw)<LIMITS['maxGlbBytes'],'GLB size exceeds contract')
    magic,version,size,length,kind = struct.unpack_from('<4sIII4s',raw)
    require((magic,version,size,kind)==(b'glTF',2,len(raw),b'JSON'),'invalid GLB header')
    doc = json.loads(raw[20:20+length])
    n,kind = struct.unpack_from('<I4s',raw,20+length)
    binary = memoryview(raw)[28+length:]
    require(kind==b'BIN\0' and n==len(binary) and not (length%4 or n%4),'bad BIN chunk')
    require(doc['asset']['version']=='2.0' and not doc.get('animations'),'expected static glTF 2.0')
    require(not doc.get('extensionsRequired'),'external decoder required')
    require(len(doc['buffers'])==1 and 'uri' not in doc['buffers'][0]
            and 0<=n-doc['buffers'][0]['byteLength']<=3,'unexpected buffers')

    def view(i):
        require(0<=i<len(doc['bufferViews']),'invalid bufferView')
        v = doc['bufferViews'][i]
        start,end = v.get('byteOffset',0),v.get('byteLength')
        require(v['buffer']==0 and start>=0 and start%4==0 and end>0 and
                start+end<=doc['buffers'][0]['byteLength'],'invalid buffer bounds')
        return binary[start:start+end]

    def read(i,kind,component,normalized=False):
        require(0<=i<len(doc['accessors']),'invalid accessor')
        a = doc['accessors'][i]
        require((a['type'],a['componentType'],a.get('normalized',False))==
                (kind,component,normalized),f'accessor {i} format')
        count = a['count']
        require(0<count<=100000,'invalid accessor count')
        width = {'VEC2':2,'VEC3':3,'VEC4':4,'SCALAR':1,'MAT4':16}[kind]
        fmt = '<'+str(width)+{5121:'B',5123:'H',5126:'f'}[component]
        if 'sparse' in a:
            sp = a['sparse']
            require(sp['indices']['componentType']==5123 and 'bufferView' not in a,
                    'expected sparse displacement')
            ids = [k for k, in struct.iter_unpack('<H',view(sp['indices']['bufferView']))]
            values = list(struct.iter_unpack(fmt,view(sp['values']['bufferView'])))
            require(ids==sorted(set(ids)) and len(ids)==len(values)==sp['count']>0
                    and ids[-1]<count,'bad sparse indices')
            out = [(0.,)*width]*count
            for index,value in zip(ids,values):
                out[index] = value
        else:
            out = list(struct.iter_unpack(fmt,view(a['bufferView'])))
        require(len(out)==count,f'accessor {i} length')
        if component==5126:
            require(all(math.isfinite(x) for v in out for x in v),'nonfinite float')
            if kind=='VEC3' and 'min' in a:
                for key,func in [('min',min),('max',max)]:
                    require(a[key]==[func(v) for v in zip(*out)],'invalid position bounds')
        return out

    nodes = doc['nodes']
    roots = doc['scenes'][doc['scene']]['nodes']
    require(len(roots)==1 and len(doc['skins'])==1,'expected one rig')
    root = nodes[roots[0]]
    expected = dict(rigVersion=CONTRACT['rigVersion'],companionId=name)
    require(root.get('extras')==expected,'invalid root metadata')
    require(not any(k in root for k in ('rotation','scale','translation','matrix')),'root transform')
    skin = doc['skins'][0]
    joints = skin['joints']
    require([nodes[i]['name'] for i in joints]==[b['name'] for b in CONTRACT['bones']],
            'bone order or names')
    require(len(joints)==25 and skin['skeleton']==joints[0] and joints[0] in root['children'],
            'skeleton root')
    parents = {}
    for i,node in enumerate(nodes):
        for j in node.get('children',[]):
            require(j not in parents and 0<=j<len(nodes),'invalid node hierarchy')
            parents[j] = i
    require(set(parents)==set(range(len(nodes)))-set(roots),'orphan node')
    binds = read(skin['inverseBindMatrices'],'MAT4',5126)
    require(len(binds)==len(joints),'inverse bind count')
    pivots = {}
    for i,bone,matrix in zip(joints,CONTRACT['bones'],binds):
        parent = bone['parent']
        require((nodes[parents[i]]['name'] if parent else None)==parent,'bone parent '+bone['name'])
        require(not any(k in nodes[i] for k in ('rotation','scale','matrix')),'non-neutral joint')
        pos = [a+b for a,b in zip(pivots.get(parent,(0,0,0)),nodes[i].get('translation',[0]*3))]
        pivots[bone['name']] = pos
        target = [1,0,0,0,0,1,0,0,0,0,1,0,*[-x for x in pos],1]
        require(len(target)==16 and max(abs(x-y) for x,y in zip(matrix,target))<1e-6,'bind pose mismatch')
    require(pivots['Eye_L'][0]>0>pivots['Eye_R'][0] and pivots['Eye_L'][2]>0,'orientation')
    require([m['name'] for m in doc['meshes']]==CONTRACT['meshes'],'mesh names')
    require(len(nodes)==1+len(joints)+len(doc['meshes']),'unexpected scene nodes')
    triangles = calls = morphs = 0
    all_y = []
    used = set()
    deltas = {}
    for i,mesh in enumerate(doc['meshes']):
        part = mesh['name']
        instances = [j for j,node in enumerate(nodes) if node.get('mesh')==i]
        require(len(instances)==1 and instances[0] in root['children'],'expected one instance')
        node = nodes[instances[0]]
        require(node['name']==part and node['skin']==0 and
                not any(k in node for k in ('rotation','scale','matrix','translation')),'mesh binding')
        require(mesh['primitives'],'empty mesh')
        for primitive in mesh['primitives']:
            calls += 1
            require(primitive.get('mode',4)==4,'expected triangles')
            attrs = primitive['attributes']
            require(set(attrs)=={'POSITION','NORMAL','TEXCOORD_0','WEIGHTS_0','JOINTS_0'},
                    'vertex streams')
            pos = read(attrs['POSITION'],'VEC3',5126)
            normals = read(attrs['NORMAL'],'VEC3',5126)
            uv = read(attrs['TEXCOORD_0'],'VEC2',5123,True)
            weights = read(attrs['WEIGHTS_0'],'VEC4',5121,True)
            indices = read(attrs['JOINTS_0'],'VEC4',5121)
            require(all(len(a)==len(pos) for a in (uv,normals,weights,indices)),'stream lengths')
            require(all(abs(sum(t*t for t in v)-1)<1e-4 for v in normals),part+' nonunit normals')
            all_y.extend(v[1] for v in pos)
            for w,j in zip(weights,indices):
                require(sum(w)==255 and max(j)<len(joints) and
                        sum(t>0 for t in w)<=LIMITS['maxInfluences'],'invalid weights')
                used.update(k for t,k in zip(w,j) if t)
                if part in ('Pupil','Iris','Cornea'):
                    prefix = {'Pupil':'Pupil_','Iris':'Eye_','Cornea':'Head'}[part]
                    require(all(nodes[joints[k]]['name'].startswith(prefix)
                                for t,k in zip(w,j) if t),'wrong eye driver')
            faces = read(primitive['indices'],'SCALAR',5123)
            require(len(faces)%3==0 and max(faces)[0]<len(pos),'triangle indices')
            triangles += len(faces)//3
            targets = primitive.get('targets',[])
            mat = doc['materials'][primitive['material']]
            if part=='Cornea':
                cornea = pos
                require(mat.get('alphaMode')=='BLEND' and
                        0<mat['pbrMetallicRoughness']['baseColorFactor'][3]<1,'corneal glass')
            elif part in ('Body','Groom','Face'):
                pbr = mat['pbrMetallicRoughness']
                require((pbr['baseColorTexture']['index'],mat['normalTexture']['index'],
                         mat['occlusionTexture']['index'],pbr['metallicRoughnessTexture']['index'])
                        ==(0,1,2,2),'PBR texture bindings')
            if part=='Face':
                face = pos
                face_indices = [i for i, in faces]
                require(mesh['extras']['targetNames']==CONTRACT['morphs'] and
                        mesh['weights']==[0]*28 and len(targets)==28,'morph order')
                morphs += len(targets)
                unique = set()
                for key,target in zip(CONTRACT['morphs'],targets):
                    delta = read(target['POSITION'],'VEC3',5126)
                    amplitude = max(math.hypot(*v) for v in delta)
                    require(len(delta)==len(pos) and .001<amplitude<.16,key+' displacement')
                    deltas[key] = delta
                    unique.add(tuple(delta))
                require(len(unique)==28,'duplicate shape keys')
            else:
                require(not targets,'morphs outside Face')
    require(set(range(1,25))<=used,'unused joint drivers')
    check_lids(face,face_indices,deltas,cornea,pivots)
    require(abs(min(all_y))<1e-6 and abs(max(all_y)-LIMITS['seatedHeightMeters'])<1e-6,
            'ground or seated height')
    require(0<triangles<=LIMITS['maxTriangles'] and calls<=LIMITS['maxDrawCalls'] and morphs==28,
            f'{triangles} triangles, {calls} calls, {morphs} morphs')
    require(len(doc['images'])==len(doc['textures'])==3,'expected three packed textures')
    for i,n in enumerate((1024,512,256)):
        image = doc['images'][doc['textures'][i]['source']]
        require('uri' not in image and image['mimeType'] in ('image/jpeg','image/png') and
                image_dimensions(view(image['bufferView']))==(n,n),'embedded map dimensions')
    return dict(sha256=hashlib.sha256(raw).hexdigest(),bytes=len(raw),triangles=triangles,
                drawCalls=calls,morphCount=morphs,boneCount=len(joints))


def audit():
    data = {n:inspect_glb(n,(ASSETS/(n+'.glb')).read_bytes()) for n in CONTRACT['companions']}
    require(sum(v['bytes'] for v in data.values())<LIMITS['maxTotalGlbBytes'],'aggregate size')
    return data


def audit_renders(name):
    """Check all studio plates, including the labelled sheets, down to PNG CRCs."""
    sizes = dict.fromkeys(('front','three-quarter','profile','back','smile','blink','listening'),
                          (896,896))
    sizes.update({'eyes-closeup':(1024,1024),'viseme-sheet':(1024,1112),
                  'comparison':(1536,812),'morph-sheet':(1280,2548)})
    distinct = set()
    for view,expected in sizes.items():
        path = ROOT/'results/companions'/name/(view+'.png')
        data = path.read_bytes()
        require(data.startswith(b'\x89PNG\r\n\x1a\n') and image_dimensions(data)==expected,
                f'{name}/{view} dimensions')
        pos = 8
        pixels = bytearray()
        while pos<len(data):
            size,tag = struct.unpack_from('>I4s',data,pos)
            end = pos+8+size
            require(end+4<=len(data) and zlib.crc32(data[pos+4:end])==
                    struct.unpack_from('>I',data,end)[0],f'{name}/{view} PNG corruption')
            if tag==b'IDAT':
                pixels.extend(data[pos+8:end])
            pos = end+4
        require(tag==b'IEND' and pixels,f'{name}/{view} incomplete')
        distinct.add(hashlib.sha256(zlib.decompress(pixels)).digest())
    require(len(distinct)==len(sizes),f'{name} repeated QA frames')


def write_manifest():
    (ASSETS/'manifest.json').write_text(json.dumps(audit(),indent=2)+'\n')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--qa',action='store_true',help='also verify the local reimport renders')
    args = parser.parse_args()
    data = audit()
    require(data==json.loads((ASSETS/'manifest.json').read_text()),'manifest mismatch')
    for name,row in data.items():
        if args.qa:
            audit_renders(name)
        print('PASS',name,row)
    print('Total bytes',sum(row['bytes'] for row in data.values()))


if __name__=='__main__':
    main()

