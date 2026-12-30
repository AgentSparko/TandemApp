"""Build the four call companions, in metres in glTF coordinates.

blender --background --factory-startup --python-exit-code 1 --python tools/build_companions.py
Optional arguments after --: --only shiba, --pack-only, --render-only, --views front blink.
Requires Blender 5.2 and a system python3 with Pillow for in-memory JPEG encoding.
All texture coordinates in the sculpt are in atlas pixels, origin top left.
"""

import argparse
import json
import math
import random
import struct
import subprocess
import sys
from pathlib import Path
from math import cos, sin, exp, sqrt, pi, asin, atan2

import bpy
import bmesh
import numpy as np
from mathutils import Vector

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
from validate_companions import CONTRACT, ASSETS, ROOT, inspect_glb, write_manifest

TAU = 2*pi
SIDES = ((1, '_L'), (-1, '_R'))
BONES = [b['name'] for b in CONTRACT['bones']]
MORPHS = CONTRACT['morphs']
VIEWS = ('front', 'three-quarter', 'profile', 'back', 'eyes-closeup', 'smile',
         'blink', 'listening', 'viseme-sheet', 'morph-sheet', 'comparison')
# eye level, cheek breadth, skull depth, muzzle projection, orbit radius,
# orbit centre, gape width, gape level, ear height, outer ear sweep.
LANDMARKS = {
    'shiba':  (.637, .320, .245, .087, .069, .124, .085, -.147, .397, .216),
    'fox':    (.608, .304, .232, .132, .068, .121, .076, -.151, .465, .274),
    'kitten': (.642, .329, .242, .053, .078, .126, .065, -.135, .388, .252),
    'owl':    (.675, .362, .237, .022, .090, .132, .053, -.135, .312, .254),
}
# guard hair, undercoat, countershading, shadow, iris, iris sunburst
PALETTE = {
    'shiba':  ('B85720','FFAD48','FFF1D5','8C3A1D','67300E','FFAB22'),
    'fox':    ('AF3512','FF751E','FFF4DB','762516','762711','FF9725'),
    'kitten': ('E89A49','FFD280','FFF1D7','9E431C','208478','D6EF71'),
    'owl':    ('E3DEE0','FFF9EE','FFFAEB','6A6165','FFA910','FFF68F'),
}
# Material swatches, each with a separate roughness. The iris, nose and
# larger fur clumps have their own UV islands in addition to these chips.
CHIPS = {
    'lash': ('29151A', .44), 'line': ('461E23', .59), 'dark': ('150B16', .32),
    'throat': ('3A111E', .84), 'tongue': ('F47783', .37), 'gum': ('AE384F', .50),
    'ivory': ('FFF2D6', .50), 'snow': ('FFF9EF', .68), 'rose': ('FEAB91', .51),
    'shade': ('DCAB82', .65), 'water': ('ADA0A1', .12), 'charcoal': ('433541', .57),
    'cream': ('', .69), 'fur': ('', .71), 'light': ('', .69), 'stripe': ('', .72),
    'rim': ('', .65), 'blush': ('D98368', .66), 'cere': ('635763', .41),
    'pearl': ('E3DEE1', .55), 'sclera': ('543532', .32), 'ink': ('050310', .48),
    'fleck': ('89818C', .66), 'nostril': ('170E18', .63),
}


def chip(key):
    i = list(CHIPS).index(key)
    return (664 + 30*(i % 12), 940 + 52*(i//12))


def color(h):
    return np.array(tuple(bytes.fromhex(h)), dtype=np.float32)


def clamp(x):
    return max(0., min(1., x))


def smooth(x):
    t = np.clip(x, 0., 1.)
    return t*t*(3-2*t)


def g(x, width):
    return exp(-(x/width)**2)


def bell(x):
    return np.exp(-x*x)


def mix(a, b, t):
    return a + (b-a)*t


def paint(a, b, t):
    return mix(a, b, np.asarray(t)[..., None])


def blend(a, b, t):
    return {a: 1-clamp(t), b: clamp(t)}


def weights(b):
    if isinstance(b, str):
        return {b: 1.}
    return b


class Species:
    def __init__(self, name):
        self.name = name
        (self.level, self.width, self.depth, self.snout, self.r, self.ex, self.mw,
         self.my, self.ear, self.sweep) = LANDMARKS[name]
        self.cat, self.fox, self.owl = name == 'kitten', name == 'fox', name == 'owl'
        self.coat, self.sun, self.cream, self.shadow, self.iris, self.gold = map(color, PALETTE[name])
        self.profile = [
            # y, half breadth, depth, sagittal offset
            (-.252, .025,.13,.066), (-.238,.32,.50,.056), (-.212,.57,.72,.039),
            (-.178,.76,.85,.025), (-.134,.927,.94,.010), (-.088,1.,.992,.001),
            (-.042,1.,1.,0), (0,.976,1.,0), (.055,.937,.974,-.003),
            (.11,.907,.926,-.009), (.165,.841,.84,-.014), (.22,.716,.703,-.020),
            (.264,.52,.52,-.024), (.294,.28,.28,-.026), (.305,.028,.03,-.026)]
        if self.fox:
            self.profile = [(y,w*(1-.24*g(y+.2,.070)+.068*g(y+.077,.038)),d,z)
                            for y,w,d,z in self.profile]
        if self.owl:
            self.profile = [(y, w*(1+.08*g(y-.114,.1)), d, z) for y,w,d,z in self.profile]
        # Fair the sagittal profile on a subdivision cage before sampling the
        # production loops. Sample the +X rail, preserving both polar caps.
        cage, _ = subdivision([(0,y,0,w,d) for y,w,d,z in self.profile],12,2)
        rail = sorted((p.y,p.x) for p,_ in cage if abs(p.z)<.00001 and p.x>0)
        if len(rail)>10:
            ry,rw = zip(*rail)
            self.profile = [(y,.58*w+.42*np.interp(y,ry,rw)/max(rw),d,z)
                            for y,w,d,z in self.profile]
        self.ez = self.skull(self.ex,0)[2]+(.012 if self.owl else .003)
        self.mz = self.skull(0, self.my)[2]
        self.rng = random.Random(653 + list(LANDMARKS).index(name))
        self.mesh = {n: Surface(n) for n in CONTRACT['meshes']}
        self.pivots = {
            'Root': (0,0,0), 'Pelvis': (0,.139,-.086), 'Spine': (0,.242,-.058),
            'Chest': (0,.365,0), 'Neck': (0,self.level-.22,0),
            'Head': (0,self.level-.067,0),
            'Jaw': (0,self.level+self.my+.021,self.mz-(.107 if self.owl else .151)),
            'Tongue': (0,self.level+self.my-.022,self.mz-.079),
        }
        for s, suffix in SIDES:
            for k, p in {
                'Shoulder': (.14,.33,.06), 'Eye': (self.ex,self.level,self.ez-.042),
                'Pupil': (self.ex-.006,self.level,self.ez+.022),
                'Ear': (.183,self.level+.159,-.035),
                'EarTip': (.225,self.level+.72*self.ear,-.014),
                'Cheek': (.197,self.level-.079,.121),
                'Whisker': ((.22 if self.owl else .073),self.level-.110,self.mz-.035),
            }.items():
                self.pivots[k+suffix] = (s*p[0],p[1],p[2])

    def section(self, y):
        return [np.interp(y, *np.asarray(self.profile).T[[0,i]]) for i in range(1,4)]

    def skull(self, x, y, angle=None):
        w,d,z = self.section(y)
        c = sqrt(max(0., 1-(x/(w*self.width))**2)) if angle is None else cos(angle)
        z += c*d*self.depth
        if c > 0:
            a = abs(x)
            # Malar arch, arched brow, infraorbital hollow, paired whisker pads.
            z += min(1., c*3)*(
                .022*g(a-.18,.095)*g(y+.081,.057)
                + .024*g(a-.118,.094)*g(y-.079-.016*g(a-.079,.061),.045)
                - .017*g(a-self.ex,.058)*g(y,.042)
                + self.snout*g(x,.100 if self.fox else .128)*g(y+.121,.10)
                + (.006 if self.owl else .024)*g(a-.048,.042)*g(y+.118,.049)
                + .024*g(x,.105)*g(y+.197,.042))
        return Vector((x,y+self.level,z))

    def face_uv(self, x, y, angle=None):
        if angle is None:
            angle = asin(max(-1., min(1., x/(self.width*self.section(y)[0]))))
        # Fold the rear quarter at the occiput. Use the freed strip on the
        # left of the texture for the outer ears, which need dense coverage.
        if angle < -pi/2:
            angle = -angle
        u = np.interp(angle, [-pi,-pi/2,0,pi/2,pi], [6,112,512,912,1018])
        return (u, 278-871*y)


class Surface:
    """Quad rings, skin and sparse displacement fields share a single vertex index."""
    def __init__(self, name):
        self.name = name
        self.xyz, self.uv, self.skin, self.tris = [], [], [], []
        self.moves = [{} for _ in MORPHS]
        self.comb_normals = {}

    def v(self, p, uv, bone, deltas=None):
        idx = len(self.xyz)
        self.xyz.append(tuple(p))
        self.uv.append(chip(uv) if isinstance(uv,str) else uv)
        self.skin.append(weights(bone))
        if deltas:
            for k,d in deltas.items():
                if sum(t*t for t in d) > 1e-10:
                    self.moves[MORPHS.index(k)][idx] = tuple(d)
        return idx

    def quad(self, a,b,c,d, flip=False):
        if flip:
            b,d = d,b
        self.tris.extend(((a,b,c),(a,c,d)))

    def bridge(self, a,b, flip=False, loop=True):
        if a is None:
            return
        assert len(a) == len(b)
        for i in range(0 if loop else 1, len(a)):
            self.quad(a[i-1],a[i],b[i],b[i-1],flip)

    def cap(self, row, flip=False):
        for j in range(1,len(row)-1):
            t = (row[0],row[j],row[j+1])
            self.tris.append(t[::-1] if flip else t)


def subdivision(rows, segments, levels=1):
    """Catmull-Clark on a closed section cage, carrying angular and root-tip parameters."""
    cage = bmesh.new()
    data = cage.verts.layers.float_vector.new('comb')
    last = None
    for i, (x,y,z,rx,rz,*tilt) in enumerate(rows):
        row = []
        for j in range(segments):
            a = TAU*j/segments
            v = cage.verts.new((x+rx*sin(a), y+(tilt[0] if tilt else 0)*cos(a), z+rz*cos(a)))
            v[data] = (sin(a), cos(a), i/(len(rows)-1))
            row.append(v)
        if last:
            for j in range(segments):
                cage.faces.new((last[j-1],last[j],row[j],row[j-1]))
        else:
            cage.faces.new(row[::-1])
        last = row
    cage.faces.new(last)
    mesh = bpy.data.meshes.new('Cage')
    cage.to_mesh(mesh)
    cage.free()
    obj = bpy.data.objects.new('Cage',mesh)
    bpy.context.collection.objects.link(obj)
    mod = obj.modifiers.new('Catmull-Clark', 'SUBSURF')
    mod.levels = levels
    evaluated = obj.evaluated_get(bpy.context.evaluated_depsgraph_get()).data
    attr = evaluated.attributes['comb'].data
    points = [(Vector(v.co), tuple(attr[i].vector)) for i,v in enumerate(evaluated.vertices)]
    faces = [tuple(f.vertices) for f in evaluated.polygons]
    bpy.data.objects.remove(obj,do_unlink=True)
    bpy.data.meshes.remove(mesh)
    return points, faces


def loft(mesh, rows, segments, sculpt):
    points, faces = subdivision(rows,segments)
    # Duplicate only the vertices straddling a UV seam on the back of a loft.
    cache = {}
    for face in faces:
        angles = [atan2(*points[k][1][:2]) for k in face]
        seam = max(angles)-min(angles) > pi
        indices = []
        for k,a in zip(face,angles):
            key = (k, seam and a < 0)
            if key not in cache:
                p,param = points[k]
                cache[key] = mesh.v(*sculpt(p.copy(), a+TAU*key[1], param[2]))
            indices.append(cache[key])
        mesh.quad(*indices)


LOCKS = ['fur','light','cream','ivory','snow','pearl','stripe','fleck']


def stroke(mesh, path, widths, uv, bone, normal=(0,0,1), ridge=.4):
    """A swept, gently folded lock, with a round spine and vanishing tip."""
    path = list(map(Vector,path))
    prev = None
    for k,(p,w) in enumerate(zip(path,widths)):
        d = (path[min(k+1,len(path)-1)]-path[max(0,k-1)]).normalized()
        across = d.cross(Vector(normal)).normalized()
        n = across.cross(d).normalized()
        row = []
        for j in (-1,0,1):
            q = p+across*w*j+n*w*ridge*(1-abs(j))
            tex = uv(k,j) if callable(uv) else uv
            if mesh.name=='Groom' and tex in LOCKS:
                # Individual wisps use a directional patch of the atlas instead
                # of a constant chip. Taper along the comb line, not across it.
                tex = (672+46*LOCKS.index(tex)+j*16,854+52*k/(len(path)-1))
            row.append(mesh.v(q,tex,bone(k) if callable(bone) else bone))
            if mesh.name=='Groom':
                mesh.comb_normals[row[-1]] = tuple((Vector(normal)+.19*j*across+.24*n).normalized())
        mesh.bridge(prev,row,loop=False)
        prev = row


def build_body_cage(s):
    body = s.mesh['Body']
    if s.owl:
        rows = [(.027,.12,.128),(.038,.19,.175),(.095,.251,.212),(.21,.291,.248),
                (.336,.294,.243),(.438,.271,.204),(.541,.214,.16),(.60,.105,.112)]
    else:
        rows = [(.004,.111,.134),(.012,.182,.169),(.083,.218,.204),(.168,.226,.206),
                (.248,.201,.19),(.319,.199,.178),(.37,.181,.164),
                (.44,.155,.145),(.531,.15,.128),(.56,.09,.08)]

    def torso(p,a,t):
        x,y,z = p
        p.z += .023*g(y-.34,.127)*g(a,.72)
        p.x *= 1+.038*g(y-.34,.06)
        if y < .29:
            b = blend('Pelvis','Spine',(y-.117)/.17)
        elif y < .41:
            b = blend('Spine','Chest',(y-.29)/.09)
        else:
            b = blend('Chest','Neck',(y-.415)/.105)
        return p, (468+min(a,pi+.19)*63, 822-295*t), b

    loft(body, [(0,y,-.066+.092*y,w,d) for y,w,d in rows], 13,torso)
    for sign,side in SIDES:
        def limb(p,a,t):
            x,y,z = p
            if s.owl:
                if y < .095:
                    p.z += .012*cos(3*a)
                return p, (37+min(pi,a)*9,880+47*t), 'Pelvis'
            if y < .09:
                # Phalanges separated by two sculpted grooves in each paw.
                groove = g(abs(x-sign*.104)-.027,.011)*g(z-.242,.074)
                p.y -= .013*groove*g(y-.061,.036)
                p.z -= .016*groove
            return p, (114+min(pi,a)*32,1009-150*t), blend('Pelvis','Shoulder'+side,(y-.065)/.192)

        def haunch(p,a,t):
            x,y,z = p
            if s.owl:
                b = blend('Chest','Shoulder'+side,(.47-y)/.32)
                p.x += sign*.016*sin(7*a+.5)*g(y-.215,.088)
                return p,(468+min(pi,a)*58,806-242*t),b
            return p,(114+min(pi,a)*32,1002-144*t),'Pelvis'

        if s.owl:
            wing = [(.188,.051,-.144,.037,.053),(.227,.114,-.106,.084,.144),
                    (.256,.237,-.043,.083,.194),(.25,.36,-.022,.093,.173),
                    (.211,.46,-.006,.095,.135),(.174,.506,-.05,.05,.083)]
            leg = [(.109,.003,.085,.081,.103),(.109,.024,.094,.106,.124),
                   (.11,.059,.047,.098,.101),(.094,.12,-.02,.067,.088)]
        else:
            wing = [(.196,.002,.001,.083,.133),(.199,.023,.023,.107,.166),
                    (.206,.067,.011,.106,.173),(.196,.098,-.066,.093,.164),
                    (.174,.171,-.105,.12,.165),(.15,.239,-.091,.108,.13),
                    (.136,.292,-.044,.045,.086)]
            leg = [(.104,.001,.162,.065,.09),(.104,.004,.157,.086,.112),
                   (.104,.042,.166,.094,.119),(.104,.079,.157,.079,.101),
                   (.108,.104,.112,.063,.071),(.118,.17,.104,.058,.068),
                   (.125,.257,.081,.076,.087),(.12,.328,.04,.08,.096),
                   (.106,.375,.04,.052,.061)]
        for cage,n,func in [(leg,10 if not s.owl else 7,limb),(wing,9,haunch)]:
            loft(body,[(x*sign,y,z,w,d) for x,y,z,w,d in cage],n,func)
        if s.owl:
            for j in (-1,0,1):
                x = sign*(.105+.052*j)
                loft(body,[(x,.003,.236,.002,.003),(x,.019,.221,.015,.017),
                           (x,.041,.199,.019,.028),(x,.058,.164,.013,.024)],
                     4,lambda p,a,t:(p,'charcoal','Pelvis'))
    build_tail(s)


def build_tail(s):
    controls = {
        'shiba': [(0,.106,-.179,.055),(.223,.111,-.229,.086),(.36,.138,-.175,.105),
                  (.413,.235,-.116,.097),(.39,.339,-.068,.083),(.297,.352,-.034,.073),
                  (.271,.266,-.005,.046),(.331,.245,.01,.003)],
        'kitten':[(0,.13,-.166,.036),(.25,.069,-.158,.048),(.379,.071,-.126,.063),
                  (.426,.14,-.098,.061),(.405,.235,-.073,.056),(.375,.304,-.056,.054),
                  (.405,.375,-.04,.047),(.445,.37,-.028,.002)],
        'fox': [(0,.124,-.18,.042),(.21,.085,-.171,.075),(.343,.12,-.093,.115),
                (.415,.158,.016,.133),(.431,.211,.119,.122),(.402,.264,.217,.092),
                (.332,.293,.277,.056),(.255,.333,.314,.003)],
        'owl': [(0,.175,-.121,.089),(0,.109,-.236,.114),(0,.061,-.344,.123),
                (0,.037,-.44,.084),(0,.032,-.478,.002)]
    }[s.name]
    data = np.asarray(controls)
    def frame(t):
        k = min(int(t),len(data)-2)
        u = t-k
        a,b,c,d = data[max(0,k-1)],data[k],data[k+1],data[min(k+2,len(data)-1)]
        return b+.5*u*(c-a+u*(2*a-5*b+4*c-d+u*(3*(b-c)+d-a)))
    for i,f in enumerate((0,.35,.68)):
        s.pivots['Tail0'+str(i+1)] = tuple(frame(f*(len(data)-1))[:3])
    last = None
    body = s.mesh['Body']
    axis = Vector((1,0,0) if s.owl else (0,0,1))
    for k,t in enumerate(np.linspace(0,len(data)-1,23)):
        f = k/22
        x,y,z,r = frame(t)
        tangent = Vector((frame(t+.001)-frame(t-.001))[:3]).normalized()
        across = tangent.cross(axis).normalized()
        axis = across.cross(tangent).normalized()
        b = blend('Tail01','Tail02',(f-.18)*3) if f<.52 else blend('Tail02','Tail03',(f-.52)*3)
        row = []
        for j in range(16):
            a = TAU*j/16
            n = axis*cos(a)+across*sin(a)
            if s.owl:
                n.y *= .29
            p = Vector((x,y,z)) + n*r*(1+.032*sin(5*a+4*f))
            row.append(body.v(p,(245+277*f,934+62*cos(a)),b))
            if k in (5,8,11,14,17) and j%4 == k%4:
                stroke(s.mesh['Groom'], [p-n*.009,p+tangent*.014+n*.002,
                       p+tangent*.027+n*.002],[.006,.004,.0001],
                       lambda l,m:(245+277*f+5*l,934+54*cos(a)+m*4),b,n,.18)
        body.bridge(last,row)
        if last is None:
            body.cap(row,True)
        last = row
    body.cap(row)


def expression(s,x,y,side):
    a = abs(x)
    brow = g(y-.099,.046)
    inner = brow*g(a-.072,.054)
    outer = brow*g(a-.17,.057)
    cheek = g(a-.173,.085)*g(y+.085,.051)
    return {
        'browInnerUp'+side: (-.006*inner*(1 if x>0 else -1),.027*inner,.007*inner),
        'browOuterUp'+side: (0,.029*outer,.005*outer),
        'browDown'+side: (-.011*inner*(1 if x>0 else -1),-.021*(outer+inner),.008*inner),
        'cheekSquint'+side: (0,.020*cheek,.014*cheek)
    }


def head_skin(s,x,y,side):
    if y < -.153 and abs(x)<.14:
        return blend('Head','Jaw',.88*clamp((-y-.157)/.053)*g(x,.096))
    return blend('Head','Cheek'+side,.45*g(abs(x)-.236,.078)*g(y+.097,.076))


def build_head_cage(s):
    face = s.mesh['Face']
    # The front of the cranial loft has three windows. Their boundaries are
    # shared by the concentric orbicular and labial edge loops.
    aa = [0,.054,.17,.29,.413,.545,.691,.863,1.062,1.30,pi/2]
    angles = [-a for a in aa[:0:-1]]+aa+list(np.linspace(pi/2,1.5*pi,17)[1:-1])
    ys = [-.251,-.238,-.215,-.183,s.my,-.116,-.093,-.061,-.032,0,
          .038,.073,.11,.143,.175,.207,.235,.259,.279,.294,.303]
    if s.owl:
        ys[6:13] = [-.107,-.077,-.04,0,.041,.086,.124]
    windows = [(11,17,6,12),(3,9,6,12),(6,14,2,6)]
    grid = {}
    for j,y in enumerate(ys):
        for i,a in enumerate(angles):
            if any(l<i<r and b<j<t for l,r,b,t in windows):
                continue
            x = sin(a)*s.width*s.section(y)[0]
            p = s.skull(x,y,a)
            side = '_L' if x>=0 else '_R'
            moves = expression(s,x,y,side) if cos(a)>.28 else {}
            skin = head_skin(s,x,y,side) if cos(a)>.15 else 'Head'
            grid[i,j] = face.v(p, s.face_uv(x,y,a-TAU if a>pi else a),skin,moves)
    for j in range(len(ys)-1):
        for i in range(len(angles)):
            if any(l<=i<r and b<=j<t for l,r,b,t in windows):
                continue
            k = (i+1)%len(angles)
            face.quad(grid[i,j],grid[k,j],grid[k,j+1],grid[i,j+1])
    for j in [0,len(ys)-1]:
        face.cap([grid[i,j] for i in range(len(angles))],j==0)

    def boundary(l,r,b,t):
        mid = (b+t)//2
        return [grid[i,j] for i,j in (
            [(r,j) for j in range(mid,t)] + [(i,t) for i in range(r,l,-1)]
            + [(l,j) for j in range(t,b,-1)] + [(i,b) for i in range(l,r)]
            + [(r,j) for j in range(b,mid)])]
    for (sign,side),window in zip(SIDES,windows):
        sculpt_eyelids(s,sign,side,boundary(*window))
        build_layered_eyes(s,sign,side)
    sculpt_muzzle(s,boundary(*windows[2]))
    sculpt_nose(s)


def sculpt_eyelids(s,sign,side,last):
    face = s.mesh['Face']
    R = s.r
    cx = sign*s.ex
    border = [Vector(face.xyz[i]) for i in last]
    # Roll from the brow and malar plane into the dark, wet free margin.
    for k,(radius,edge,lift,travel) in enumerate([
            (1.24,.61,.006,.02),(1.205,.21,.012,.12),(1.145,0,.018,.39),
            (1.075,0,.020,.73),(1.038,0,.019,.92),(1.0,0,.016,1.),(.982,0,.009,1.)]):
        row = []
        for j,q in enumerate(border):
            angle = TAU*j/len(border)
            u,v = cos(angle),sin(angle)
            top = j<=len(border)//2
            tilt = (.105 if s.fox else .042)*sign*u
            half = (.856 if top else .771) if not s.owl else .948
            y = R*(v*half*radius+tilt)
            x = cx+R*u*radius
            z = s.ez-.27*sign*(x-cx)+lift
            p = Vector((x,s.level+y,z)).lerp(q,edge)
            tex = s.face_uv(p.x,p.y-s.level)
            if k>=5:
                tex = 'lash' if top or s.owl else 'line'
            # The lid travels on a chord outside the convex corneal envelope.
            # Both margins arrive on the same shallow smiling arc.
            falloff = abs(v)**.72
            meet = R*(.14*(1-u*u)+tilt)
            d = (meet-y)*travel
            moves = expression(s,p.x,p.y-s.level,side)
            moves[('eyeBlinkUpper' if top else 'eyeBlinkLower')+side] = (
                0,d,(.027 if top else .024)*falloff*travel)
            moves['eyeSquint'+side] = (0,R*(-.082 if top else .49)*travel*falloff,
                                       (.019 if top else .013)*travel*falloff)
            moves['eyeWide'+side] = (R*u*travel*.061,R*v*travel*.156,-.004*travel)
            row.append(face.v(p,tex,'Head',moves))
        face.bridge(last,row)
        last = row


def build_layered_eyes(s,sign,side):
    R = s.r
    def point(dx,dy,depth):
        return Vector((sign*s.ex+dx,s.level+dy,s.ez+depth-.27*sign*dx))
    def disc(name,rings,bone,uv,offset=0.,vertical=1.):
        mesh = s.mesh[name]
        last = None
        for radius,depth in rings:
            row = []
            for j in range(32):
                a = TAU*j/32
                u,v = cos(a)*radius,sin(a)*radius
                p = point(R*u-offset*sign,R*v*vertical,depth)
                row.append(mesh.v(p,uv(u,v) if callable(uv) else uv,bone))
            mesh.bridge(last,row,True)
            if last is None:
                mesh.cap(row)
            last = row
    disc('Eyes',[(.19,.008),(.77,.005),(.98,-.002),(1.10,-.018),(1.04,-.048)],
         'Eye'+side,'dark' if s.owl else 'sclera')
    ir = .895 if s.owl else .876
    disc('Iris',[(.225,.011),(.52,.012),(.76,.0135),(ir,.011)],
         'Eye'+side,lambda u,v:(854+169*u,675-169*v),.005)
    pr = (.458 if s.cat else .574 if s.owl else .638)
    disc('Pupil',[(.25,.017),(pr,.015)],'Pupil'+side,'ink',.005,1.49 if s.cat else 1.)
    disc('Cornea',[(.12,.029),(.39,.0275),(.64,.023),(.83,.017),(.975,.009),(1.037,.001)],
         'Head','snow')
    mesh = s.mesh['Eyes']
    last = None
    for a in np.linspace(1.11*pi,1.89*pi,17):
        dx = cos(a)*R
        y = R*((.948 if s.owl else .771)*sin(a)+(.105 if s.fox else .042)*sign*cos(a))
        row = [mesh.v(point(dx,y+v,.0115),'water','Head') for v in (.001,.0035)]
        mesh.bridge(last,row,True,False)
        last = row


def lip_keys(s,u,v,k,sign,side):
    # k is zero on the fixed perimeter and one at the lip seam.
    w = k*(1-u*u)
    lower = float(v<0)
    x = s.mw*u
    d = {
        'mouthClose': (0,(.004*lower-.002*(1-lower))*abs(v)*k,.006*w),
        'jawOpen': (-.125*x*k, -.014*w*lower+.004*w, -.008*w),
        'mouthFunnel': (-.36*x*k, .017*v*k,.023*w),
        'mouthPucker': (-.48*x*k, .011*v*k,.034*k),
        'mouthStretch': (.30*x*k, .004*v*k+.009*k*u*u,-.009*k*u*u),
        'mouthLowerBite': (0,.005*w*lower-.001*w,-.012*w*lower),
        'mouthSibilant': (.135*x*k,.003*v*k,.008*k),
        'mouthShush': (-.211*x*k,.009*v*k,.017*w),
        'mouthSmile'+side: (sign*.019*abs(u)*k,.024*u*u*k,.007*k*abs(u))
    }
    if s.owl:
        return {key: tuple(.63*t for t in delta) for key,delta in d.items()}
    return d


def sculpt_muzzle(s,last):
    face = s.mesh['Face']
    cavity = s.mesh['MouthInterior']
    edge = [Vector(face.xyz[i]) for i in last]
    # The split lips share their corner vertices. Roll both inward so head
    # turns never reveal a paper-thin edge behind the lip line.
    for i,(f,push,k) in enumerate([(.26,.003,.12),(.54,.007,.39),(.76,.006,.68),
                                    (.92,.004,.91),(1.,.002,1.),(1.,-.015,1.)]):
        row = []
        for j,q in enumerate(edge):
            a = TAU*j/len(edge)
            u,v = cos(a),sin(a)
            if j in (0,12):
                v = 0.
            x = s.mw*u
            y = s.my+.022*u*u+.005*g(u,.28)+(.002 if v>=0 else .004)*v
            target = s.skull(x,y)
            p = q.lerp(target,f)
            p.z = mix(p.z,s.skull(p.x,p.y-s.level).z,.84)+push
            if s.owl:
                p.z += (.042 if v<0 else .036)*(1-u*u)*f
            sign,side = SIDES[int(x<0)]
            b = clamp(-v*1.25)*k if v<0 else 0
            jaw = max(b,.78*clamp((s.my-p.y+s.level-.014)/.041)*(1-f))
            skin = blend('Head','Jaw',jaw)
            tex = s.face_uv(p.x,p.y-s.level) if i<4 else 'line'
            if s.owl and i>=4 and v<0:
                tex = 'charcoal'
            row.append(face.v(p,tex,skin,lip_keys(s,u,v,k,sign,side)))
        face.bridge(last,row)
        last = row
    # Give the lip a continuous inner lining. The first fold follows every
    # viseme so pursing cannot leave a stationary shell outside the cheek.
    lip = last
    folded = []
    for j,index in enumerate(lip):
        x,y,z = face.xyz[index]
        a = TAU*j/len(lip)
        u,v = cos(a),sin(a)
        sign,side = SIDES[int(x<0)]
        folded.append(face.v((.89*x,y+.015*v,z-.046),'throat',face.skin[index],
                             lip_keys(s,u,v,.53,sign,side)))
    face.bridge(lip,folded)
    last = None
    for j in range(3):
        row = []
        for index in folded:
            p = Vector(face.xyz[index])
            p.x *= [1.17,1.04,.77][j]
            p.y += (.012 if len(row)<=12 else -.012)*[.9,1,1.18][j]
            p.z -= [.004,.028,.052][j]
            if s.owl:
                # The owl has a short palate. Keep the rear of the mouth
                # ahead of the neck even at maximum mandible depression.
                p.z = s.mz-.008-.013*j
            row.append(cavity.v(p,'throat',face.skin[index]))
        cavity.bridge(last,row)
        last = row
    if s.owl:
        # Span matching upper/lower palate samples instead of a triangle
        # fan across a concave beak. The centre line stays behind the tongue.
        n = len(last)
        for i in range(1,n//2-1):
            cavity.quad(last[i],last[i+1],last[-i-1],last[-i])
        cavity.tris.extend([(last[0],last[1],last[-1]),
                            (last[11],last[12],last[13])])
    else:
        cavity.cap(last)
    # A shallow tongue bowl, with the tip inset behind the rolled lower lip.
    last = None
    for t,w in [(0,.65),(.3,.74),(.68,.65),(.87,.52),(1,.19)]:
        row = []
        for u in np.linspace(-1,1,9):
            p = (s.mw*w*u,s.level+s.my+(.007 if s.owl else -.016)+.008*t+.003*u*u-.004*g(t-1,.16),
                 s.mz+(-.021+.042*t if s.owl else -.113+.077*t)-.004*u*u)
            row.append(cavity.v(p,'tongue',blend('Jaw','Tongue',.67+.33*t)))
        cavity.bridge(last,row,True,False)
        last = row
    if not s.owl:
        for sign,_ in SIDES:
            x = sign*.45*s.mw
            y = s.level+s.my+.012
            z = s.skull(x,s.my+.006).z-.026
            loft(cavity,[(x,y+h,z,w,w*.75) for h,w in
                 [(-.011,.002),(-.007,.006),(.003,.007),(.01,.005)]],
                 5,lambda p,a,t:(p,'ivory' if t<.69 else 'gum','Head'))


def sculpt_nose(s):
    face = s.mesh['Face']
    base = s.my+(.047 if s.cat else .056)
    depth = s.skull(0,base).z
    width = .028 if s.cat else .047 if s.owl else .044
    height = .019 if s.cat else .029
    if s.owl:
        # The hook and mandible are rigid. Only the cere above the hook flares.
        for bottom in (False,True):
            rows = ([(-.032,.014,.009),(-.017,.032,.034),(-.003,.036,.044),
                     (.009,.031,.047),(.012,.012,.038)] if bottom else
                    [(-.019,.092,.003),(.009,.083,.023),(.034,.061,.044),
                     (.069,.031,.053),(.09,.009,.038),(.096,-.01,.018)])
            def beak(p,a,t):
                return p, 'charcoal' if bottom else 'dark', 'Jaw' if bottom else 'Head'
            loft(face,[(0,s.level+s.my+y,depth+z,w,w*(.73 if bottom else .72))
                       for y,z,w in rows],8,beak)
        depth += .065
        base = s.my+.069
    else:
        last = None
        for k,(r,d) in enumerate([(.19,1.),(.48,.97),(.70,.89),(.88,.71),
                                  (1.,.41),(.99,.06),(.76,-.55)]):
            row = []
            for j in range(24):
                a = TAU*j/24
                u,v = cos(a)*r,sin(a)*r
                x = width*u*(1+.37*v)
                y = base+height*(v-.11*g(u,.19))
                hollow = g(abs(u)-.56,.24)*g(v,.39)
                z = depth+height*(1.14*d-.31*hollow)
                sign,side = SIDES[int(u<0)]
                row.append(face.v((x,s.level+y,z),(586+47*u,935-63*v),'Head',
                             {'noseFlare'+side:(sign*.006*hollow,.004*hollow,.004*hollow)}))
            face.bridge(last,row,True)
            if last is None:
                face.cap(row)
            last = row
        # The philtrum ends at the Cupid's bow.
        pts = []
        for t in np.linspace(0,1,6):
            p = s.skull(0,mix(base-height*.7,s.my+.012,t))
            p.z += .006
            pts.append(p)
        stroke(face,pts,[.002,.002,.0016,.0014,.0014,.0012],'line','Head')
    for sign,side in SIDES:
        last = None
        for r,d in [(.2,.76),(.75,.85),(1.,1.02),(1.32,.82)]:
            row = []
            for j in range(12):
                a = TAU*j/12
                u = .555*sign+.20*r*cos(a)
                v = .023+.185*r*sin(a)+sign*.10*r*cos(a)
                p = (width*u,s.level+base+height*v,depth+height*(d-.11*sign*cos(a)*r))
                row.append(face.v(p,'nostril' if r<1 else 'cere' if s.owl else
                                  'blush' if s.cat else 'charcoal','Head',
                                   {'noseFlare'+side:(sign*.006*r,.004*r,.004*r)}))
            face.bridge(last,row,True)
            if last is None:
                face.cap(row)
            last = row


def build_ears(s):
    mesh = s.mesh['Body']
    groom = s.mesh['Groom']
    for sign,side in SIDES:
        base_y = .133 if not s.owl else .192
        width = .118 if not s.owl else .072
        def ear(u,v,d):
            h = (1+v)*.5
            x = mix(.173 if not s.owl else .217,s.sweep,h)+width*u*(1-.57*v)
            y = s.level+mix(base_y,s.ear,h)-.015*u*u
            z = -.024+.055*h*h-.048*u+.044*d
            return Vector((sign*x,y,z))
        def bone(v):
            return blend('Ear'+side,'EarTip'+side,(v+.24)/.76)
        if not s.owl:
            last = None
            for k,(r,d) in enumerate([(.13,-.37),(.39,-.31),(.592,.04),(.70,.71),
                                      (.805,1.),(.935,.84),(1,.23),(.94,-.66),
                                      (.76,-1.23),(.45,-1.55),(.12,-1.73)]):
                row = []
                if k==7:
                    # The rim is the UV seam. Never interpolate a back-facing
                    # triangle across the pink concha on the front island.
                    last = [mesh.v(mesh.xyz[idx], (52+43*cos(TAU*j/22),mesh.uv[idx][1]-433),
                                   mesh.skin[idx]) for j,idx in enumerate(last)]
                for j in range(22):
                    a = TAU*j/22
                    u,v = r*cos(a),r*sin(a)
                    p = ear(u,v,d)
                    tex = (136+102*u,681-153*v) if k<7 else (52+43*u,248-153*v)
                    row.append(mesh.v(p,tex,bone(v)))
                mesh.bridge(last,row,sign>0)
                if last is None:
                    mesh.cap(row,sign<0)
                last = row
            mesh.cap(row,sign>0)
        for k in range(10 if s.owl else 8):
            f = k/(9 if s.owl else 7)
            if s.owl:
                u = -.9+1.79*f
                end = ear(.7*u,.59+.41*sin(f*pi),.3)
                pts = [ear(u,-1,0),ear(u,-.19,.4),end]
                stroke(groom,pts,[.012,.013,.0001],'snow' if k%3 else 'pearl',
                       lambda i:bone(i*.69-1),ridge=.65)
            else:
                u = -.64+.19*k
                pts = [ear(u*.79,-.67,.43), ear(u*.86,-.38,.67),
                       ear(u*.69+.109,-.183+.29*s.rng.random(),.96)]
                stroke(groom,pts,[.009,.006,.0001],'ivory' if k%3 else 'cream','Ear'+side)
        if s.cat:
            for j in range(4):
                stroke(groom,[ear(.05,.81,.56), ear(.07,.99,.3),ear(.125+j*.054,1.19-j*.052,.21)],
                       [.009,.006,.0003],'stripe','EarTip'+side)


def build_directional_groom(s):
    groom = s.mesh['Groom']
    rng = s.rng
    for sign,side in SIDES:
        # Comb away from the infraorbital rim, flick up at the silhouette.
        for j in range(22):
            t = (j+.35*rng.random())/22
            y = .027-.191*t
            x = (.908+.051*rng.random())*s.width*s.section(y)[0]
            root = s.skull(sign*x,y)
            reach = (.048 if s.fox else .027 if s.cat else .015)*(.33+.80*rng.random())
            dy = -.019-.040*rng.random()
            apex = Vector((sign*(s.width*s.section(y+dy)[0]+reach),root.y+dy,root.z-.054))
            mid = root.lerp(apex,.46)+Vector((sign*.006,.006,.007))
            root.z -= .008
            b = 'Whisker'+side if s.owl and j%2 else 'Cheek'+side
            tex = ('snow' if j%3 else 'pearl') if s.owl else (
                ('cream' if j%3 else 'ivory') if t>.24 else ('fur' if j%4 else 'light'))
            stroke(groom,[root,mid,apex],[.011,.005+.004*rng.random(),.0001],tex,b,
                   (sign*.77,-.32,.56),.23)
        for j in range(4):
            root = s.skull(sign*(.14+j*.011),.088+.013*rng.random())
            root.z -= .001
            d = Vector((sign*.027,.009+.011*rng.random(),-.018))
            stroke(groom,[root,root+d*.58+Vector((0,.004,.006)),root+d],
                   [.002,.0016,.0001],'snow' if s.owl else 'cream','Head')
        if not s.owl:
            for j in range(6 if s.cat else 4):
                y = -.097-.006*j
                root = s.skull(sign*(.081+.004*(j%3)),y)
                root.z += .007
                length = (.287 if s.cat else .196 if s.fox else .148)*(.81+.19*rng.random())
                pts = [root+Vector((sign*length*t,(.067-.026*j)*t-.046*t*t,
                                   .045*t-.121*t*t)) for t in np.linspace(0,1,6)]
                stroke(groom,pts,[.0015,.0014,.0011,.0009,.00065,.00018],
                       'ivory' if s.cat or j%2 else 'shade',
                       lambda k:blend('Cheek'+side,'Whisker'+side,k*.52),ridge=.13)
        else:
            for j in range(12):
                a = -.19*pi+.42*pi*j/11
                p = s.skull(sign*(s.ex+.115*cos(a)),.119*sin(a))
                d = Vector((sign*.048,.045*sin(a),-.02))
                stroke(groom,[p,p+d*.55+Vector((0,0,.006)),p+d],
                       [.006,.003,.0001],'pearl' if j%4==0 else 'snow','Whisker'+side)
    # Layered breast fan, laid from the keel out towards the shoulders.
    for j in range(6 if s.owl else 4):
        count = (10+j) if s.owl else (5+2*j)
        for i in range(count):
            u = i/(count-1)*2-1
            y = (.145 if s.owl else .254)+j*.048+.036*abs(u)+rng.uniform(-.01,.01)
            a = u*(1.17 if s.owl else .87)
            width = (.276 if s.owl else .188)
            d = (.241 if s.owl else .198)
            root = Vector((width*sin(a),y,-.041+d*cos(a)))
            drop = (.082 if s.owl else .072)*(.72+.46*rng.random())
            n = Vector((sin(a),0,cos(a)))
            p = root-n*.023
            mid = root+n*.006+Vector((.006*u,-drop*.41,0))
            tip = root+n*.004+Vector((.019*u,-drop,0))
            tex = ('snow' if (i+j)%3 else 'pearl') if s.owl else ('cream' if i%3 else 'ivory')
            if s.owl:
                stroke(groom,[p,mid,mid.lerp(tip,.64)+n*.003,tip],
                       [.023,.033,.024,.002],tex,'Chest',n,.24)
                if (3*i+j)%5==0:
                    stroke(groom,[mid+n*.009,mid.lerp(tip,.26)+n*.012,mid.lerp(tip,.58)+n*.011],
                           [.009,.013,.0004],'fleck','Chest',n,.14)
            else:
                stroke(groom,[p,mid,tip],[.015,.009,.0001],tex,'Chest',n,.18)
    for j in range(6):
        x = -.056+.016*j
        p = Vector((x,s.level+.284,-.014))
        stroke(groom,[p,p+Vector((.009,.018,.002)),p+Vector((.034,.024+rng.uniform(.001,.012),-.012))],
               [.009,.005,.0001],'snow' if s.owl else 'light','Head',(0,.8,.58),.18)


def bake_pbr(s, *, relief_only=False):
    """Sample the high-frequency relief at twice the atlas resolution.

    Work in UV space to retain individual fibres at grazing angles. The red
    channel of the ORM is contact occlusion, independent of the studio lights.
    """
    rng = np.random.default_rng(815)
    N = 2048
    albedo = np.full((N,N,3),s.coat,dtype='f')
    relief = np.zeros((N,N),dtype='f')
    orm = np.full((N,N,3),(255,179,0),dtype='f')

    def tile(x,y,w,h):
        sl = np.s_[y*2:(y+h)*2,x*2:(x+w)*2]
        v,u = np.mgrid[:2*h,:2*w].astype('f')*.5
        return albedo[sl],relief[sl],orm[sl],u+x,v+y

    def comb(u,v,angle):
        # Advection through several octaves of value noise. Each strand
        # follows the local growth direction, with a much shorter cross grain.
        source = rng.normal(size=(1024,1024)).astype('f')
        def noise(x,y):
            i,j = np.floor(x).astype('i'),np.floor(y).astype('i')
            a,b = x-i,y-j
            i &= 1023
            j &= 1023
            return mix(mix(source[j,i],source[j,(i+1)&1023],a),
                       mix(source[(j+1)&1023,i],source[(j+1)&1023,(i+1)&1023],a),b)
        a = angle+.133*noise(u/13,v/13)+.061*noise(u/5,v/5)
        dx,dy = np.sin(a),np.cos(a)
        fibre = np.zeros_like(u)
        for t in range(-6,7):
            fibre += noise(u+dx*t,v+dy*t)*(7-abs(t))*.082
        return fibre,noise(u/9,v/9)*.58+noise(u/24,v/24)*.42

    rgb,h,mat,U,V = tile(0,0,1024,510)
    y = (278-V)/871
    a = np.interp(U,[6,112,512,912,1018],[-pi,-pi/2,0,pi/2,pi]).astype('f')
    x = np.abs(np.sin(a)*s.width*s.section(y)[0]).astype('f')
    f,c = comb(U,V,np.sign(a)*np.arctan2(x,.115-y*.49)*smooth((pi-abs(a))*.86))
    fade = 1-.53*smooth((abs(a)-1.53)*1.6)
    f *= fade
    c *= fade
    h[:] = f+.52*c
    x += .0028*f+.003*c
    y += .0021*f+.003*c
    front = smooth((2.12-np.abs(a))*1.65)
    rho = np.hypot((x-s.ex)/s.r,y/s.r)
    orbit = bell((rho-.98)/.241)*front
    brow = ((x-.119)/.045)**2+((y-.102+.16*(x-.11))/.023)**2
    if s.owl:
        heart = ((x-.117)/.181)**2+((y+.015-.32*(x-.113))/.190)**2
        rgb[:] = paint(s.coat,s.cream,smooth((1.06-heart)*6)*front)
        rim = bell((heart-.96)/.105)*front
        rgb[:] = paint(rgb,color('A09391'),.68*rim)
        h += .95*np.cos(68*heart+f*.23)*rim
        # A narrow lash root with pale mobile feathers. A broad dark socket
        # would stretch across the entire disc when the eyelids meet.
        rgb[:] = paint(rgb,color('42323A'),bell((rho-1.026)/.109)*front*.87)
        fleck = smooth((np.sin(x*232+y*44)-.73)*5)*smooth((y-.15)*12)
        rgb[:] = paint(rgb,s.shadow,fleck*.54)
    else:
        rgb[:] = paint(s.coat,s.sun,(.42+.18*c+.24*bell(x/.083))*front)
        if s.cat:
            # Splayed tabby M with a forked centre, temples and cheek bars.
            # Each half rises away from the central dip to a high brow peak
            # then descends towards the outer eye.
            m = np.where(x<.043,abs(y-.158-1.52*x),abs(y-.223+2.32*(x-.043)))
            marks = smooth((.018-m)*108)*smooth((y-.123)*67)*smooth((.102-x)*64)
            marks += bell((x-.121-.50*(y-.125))/.018)*smooth((y-.128)*43)
            for i in range(3):
                marks += bell((y-.051*i+.081-.45*(x-.222))/.015)*smooth((x-.187)*34)
            marks += bell((x-.02)/.015)*smooth((y-.236)*40)
            rgb[:] = paint(rgb,s.shadow,smooth(marks)*.91)
        elif s.fox:
            rgb[:] = paint(rgb,s.shadow,.48*bell((x-.115)/.077)*bell((y-.021)/.102))
            rgb[:] = paint(rgb,s.sun,.41*bell(x/.046)*front)
        else:
            rgb[:] = paint(rgb,s.shadow,.39*bell((x-.21)/.096)*bell((y-.145)/.15))
        # Cream cheek saddles turn up at the temples, the bridge stays warm.
        line = -.083+.078*smooth((x-.137)*6)-.041*bell(x/.040)
        if s.fox:
            line += .036*smooth((x-.176)*9)
        cream = smooth((line-y+.014)*42)*front
        muzzle = smooth((1.18-((x-.045)/.075)**2-((y+.132)/.054)**2)*3)*front
        rgb[:] = paint(rgb,s.cream,np.maximum(cream,muzzle))
        rgb[:] = paint(rgb,color('602917'),.48*orbit)
        rgb[:] = paint(rgb,s.cream,smooth((1.35-brow)*1.69)*front*(.57 if s.fox else .96))
        for i in range(3):
            for j in range(2):
                spot = bell((x-.051-i*.015-j*.006)/.0038)*bell((y+.104+j*.016+i*.005)/.0033)
                rgb[:] = paint(rgb,s.shadow,spot*front*.61)
    occlusion = (.31*orbit+.32*bell((y-s.my-.046)/.026)*bell(x/.049)*front
                 +.14*bell((y+.224)/.030)+.19*bell((y-s.my)/.016)*bell(x/.079)*front)
    mat[:,:,0] *= 1-occlusion
    rgb[:] *= (1-.55*occlusion)[...,None]
    rgb[:] += (f*10+c*12)[...,None]

    rgb,h,mat,U,V = tile(0,510,249,337)
    u,v = (U-136)/102,(681-V)/153
    r = np.hypot(u,v)
    f,c = comb(U,V,-u*.75)
    h[:] = f+.5*c
    r += .014*f+.012*c
    rgb[:] = paint(color('863B43'),color('FFA890'),smooth(r*1.65))
    rgb[:] = paint(rgb,s.cream,smooth((r-.485)*7))
    rgb[:] = paint(rgb,s.coat,smooth((r-.729)*16))
    if s.fox:
        rgb[:] = paint(rgb,color('372830'),smooth((v-.48)*7)+smooth((r-.88)*10)*smooth((.48-v)*7))
    if s.cat:
        rgb[:] = paint(rgb,s.shadow,smooth((v-.77)*8))
    rgb[:] += (f*10+c*9)[...,None]
    mat[:,:,0] = 170+82*smooth(r*1.5)
    rgb,h,mat,U,V = tile(0,0,103,510)
    v = (248-V)/153
    f,c = comb(U,V*.65,(U-52)*.003)
    base = color('322735') if s.fox else s.coat
    outer = color('693220') if s.fox else s.sun
    rgb[:] = paint(base,outer,.51*smooth((.62-v+f*.072)*.9))
    rgb[:] += (f*8+c*5)[:,:,None]
    h[:] = f*.71
    mat[:,:,0] = 251

    rgb,h,mat,U,V = tile(249,510,437,337)
    u,t = (U-468)/63,(822-V)/295
    f,c = comb(U,V,u*.48*smooth((pi-np.abs(u))*.84))
    fade = 1-.64*smooth((np.abs(u)-2.15)*1.2)
    f *= fade
    c *= fade
    h[:] = f+.58*c
    if s.owl:
        row = np.floor(t*9)
        a = np.mod(u*3.1+row*.5,1)-.5
        v = np.mod(t*9,1)-a*a*1.38+.027*f
        rgb[:] = paint(s.cream,s.coat,.22+.49*bell(v/.22))
        h += 2.45*bell((v-.14)/.18)
        rgb[:] = paint(rgb,s.shadow,.83*bell((v-.33)/.116)*bell(a/.33)*
                       smooth((np.cos(row*81+np.floor(u*3.1+row*.5)*29)+.64)*3))
    else:
        bib = smooth((.81+.22*t-.31*bell(t/.38)-np.abs(u)+.043*f+.069*c)*8)
        rgb[:] = paint(s.coat,s.cream,bib)
        if s.cat:
            rgb[:] = paint(rgb,s.shadow,smooth((np.sin(34*t+abs(u)*3)-.45)*2)*(1-bib))
    rgb[:] += (f*10+c*10)[...,None]
    mat[:,:,0] *= 1-.39*smooth((t-.58)*3)-.13*bell((t-.12)/.12)

    rgb,h,mat,U,V = tile(686,510,338,337)
    x,y = (U-854)/149,(V-675)/149
    r,a = np.hypot(x,y),np.arctan2(y,x)
    fib = np.zeros_like(r)
    for freq in (48,92,179,277,361):
        fib += np.sin(a*freq+2*np.sin(a*13+freq)+r*7*np.sin(a*34+freq))*.090
    t = .29+.46*y+.25*np.sin(21*r)+fib
    rgb[:] = paint(s.iris,s.gold,np.clip(t,0,1))
    rgb[:] = paint(rgb,color('FFAF38'),bell((r-.62-.019*np.sin(a*30))/.05)*.58)
    rgb[:] = paint(rgb,color('231921'),smooth((r-.853)*8.5))
    rgb[:] *= (1-.65*smooth((-y+.07)*1.3))[...,None]
    mat[:,:,1] = 72

    rgb,h,mat,U,V = tile(0,847,534,177)
    t = (U-245)/277
    f,c = comb(U*1.17,V*1.51,np.where(U<227,0,pi*.49))
    h[:] = f+c*.39
    rgb[:] = s.coat
    if s.cat:
        rgb[:] = paint(rgb,s.shadow,smooth((np.cos(36*t+.029*V+.14*f)-.15)*2))
    rgb[:] = paint(rgb,s.cream,smooth((t-(.69 if s.fox else .766)+.021*f+.02*c)*16))
    mask = U<228
    leg = (1009-V)/150
    rgb[mask] = paint(s.coat,color('51303A') if s.fox else s.cream,
                      smooth((.54-leg[mask]+.045*f[mask])*8))
    if s.cat:
        rgb[mask] = paint(rgb[mask],s.shadow,smooth((np.sin(leg[mask]*25)-.48)*3)*
                          smooth((leg[mask]-.458)*8))
    toes = bell((abs(U-114)-10)/2.1)*bell((leg-.18)/.12)
    rgb[:] *= (1-.26*toes)[...,None]
    h -= toes*2
    rgb[:] += (f*9+c*7)[...,None]
    rgb,h,mat,U,V = tile(534,847,115,177)
    h[:] = rng.normal(size=h.shape)*1.72
    rgb[:] = color('ED8079' if s.cat else '30212A')+h[...,None]*5
    mat[:,:,1] = 72
    for name,(hexcode,rough) in CHIPS.items():
        x,y = chip(name)
        rgb,h,mat,U,V = tile(x-15,y-26,30,52)
        rgb[:] = color(hexcode) if hexcode else {
            'fur':s.coat,'cream':s.cream,'light':s.sun,'stripe':s.shadow,
            'rim':mix(s.cream,s.coat,.24)}[name]
        mat[:,:,1] = rough*255
    bases = [s.coat,s.sun,s.cream,color('FFF2D6'),color('FFFAF1'),
             color('E7E1DE'),s.shadow,color('89818C')]
    for i,base in enumerate(bases):
        rgb,h,mat,U,V = tile(649+46*i,847,46,66)
        f,c = comb(U,V,(U-672-46*i)*.009)
        h[:] = f+.3*c
        rgb[:] = base*(.84+.16*smooth((V-847)/52))[...,None]+(13*f+7*c)[...,None]
        mat[:,:,0] = 213+42*smooth((V-847)/38)
    if relief_only:
        return relief
    def down(data,scale):
        n = len(data)//scale
        return data.reshape(n,scale,n,scale,-1).mean(axis=(1,3))
    dy,dx = np.gradient(down(relief,4)[:,:,0])
    normals = np.stack((-dx*.34,dy*.34,np.ones_like(dx)),axis=-1)
    normals /= np.linalg.norm(normals,axis=-1)[:,:,None]
    return [np.clip(im,0,255).astype('u1') for im in
            (down(albedo,2),128+127*normals,down(orm,8))]


def jpeg(pixels,quality,subsample):
    # Blender does not include Pillow. Use stdin/stdout to avoid sidecar files.
    return subprocess.run(['python3','-B','-c',"""
import sys
from io import BytesIO
from PIL import Image
n,q,s = map(int,sys.argv[1:])
buf = BytesIO()
Image.frombytes("RGB",(n,n),sys.stdin.buffer.read()).save(
    buf,'JPEG',quality=q,subsampling=s,optimize=True)
sys.stdout.buffer.write(buf.getvalue())
""",str(len(pixels)),str(quality),str(subsample)],input=pixels.tobytes(),
        stdout=subprocess.PIPE,check=True).stdout


def index_surface(mesh,scale,ymin):
    """Split material seams without splitting the underlying smooth normals."""
    p = np.array(mesh.xyz,dtype=float)
    p[:,1] -= ymin
    p *= scale
    triangles = np.array(mesh.tris)
    n = np.zeros_like(p)
    a,b,c = p[triangles].transpose(1,0,2)
    cross = np.cross(b-a,c-a)
    valid = np.linalg.norm(cross,axis=1)>1.e-11
    triangles = triangles[valid]
    for col in triangles.T:
        np.add.at(n,col,cross[valid])
    n /= np.maximum(1.e-16,np.linalg.norm(n,axis=1)[:,None])
    for k,normal in mesh.comb_normals.items():
        n[k] = normal
    tex = np.asarray(mesh.uv)
    swatches = set(map(chip,CHIPS))
    keys,indices,source,uv = {}, [], [], []
    for tri in triangles:
        coords = [tuple(mesh.uv[i]) for i in tri]
        chips = [v for v in coords if v in swatches]
        if len(chips)==3:
            fixed = max(chips,key=chips.count)
            coords = [fixed]*3
        elif chips:
            others = [v for v in coords if v not in swatches]
            coords = [tuple(np.mean(others,axis=0)) if v in swatches else v for v in coords]
        elif mesh.name=='Face' and np.ptp(tex[tri,0])>512:
            coords = [(1024-x if x<512 else x,y) for x,y in coords]
        for i,coord in zip(tri,coords):
            if (i,coord) not in keys:
                keys[i,coord] = len(source)
                source.append(i)
                uv.append(coord)
            indices.append(keys[i,coord])
    joints,skin = [],[]
    for i in source:
        bind = [(BONES.index(k),v) for k,v in mesh.skin[i].items() if v>0]
        assert 0<len(bind)<=4
        bind.extend([(0,0)]*(4-len(bind)))
        j,w = zip(*bind)
        w = np.array(w)*255/sum(w)
        b = np.rint(w).astype(int)
        b[np.argmax(w)] += 255-sum(b)
        joints.append([joint if influence else 0 for joint,influence in zip(j,b)])
        skin.append(b)
    return (p[source],n[source],np.rint(np.clip(np.array(uv)/1024,0,1)*65535),
            joints,skin,indices,source)


class BinaryGLTF:
    """Direct GLB writer. Pack quantized streams after the indexed float export."""
    def __init__(self,s):
        self.binary = bytearray()
        self.doc = {
            'asset':{'version':'2.0','generator':'Companion Studio'},
            'scene':0,'scenes':[{'nodes':[0]}],
            'nodes':[{'name':'Companion','children':[1],
                      'extras':{'rigVersion':CONTRACT['rigVersion'],'companionId':s.name}}],
            'bufferViews':[],'accessors':[],'meshes':[],'materials':[],
            'textures':[{'source':i} for i in range(3)],'images':[],
        }

    def view(self,data):
        while len(self.binary)%4:
            self.binary.append(0)
        views = self.doc['bufferViews']
        views.append(dict(buffer=0,byteOffset=len(self.binary),byteLength=len(data)))
        self.binary.extend(data)
        return len(views)-1

    def accessor(self,array,kind,normalized=False,bounds=False,sparse=False):
        a = np.asarray(array,dtype=kind)
        count = len(a)
        item = {'count':count,'type':{1:'SCALAR',2:'VEC2',3:'VEC3',4:'VEC4',16:'MAT4'}[a.size//count],
                'componentType':{'<f4':5126,'<u2':5123,'u1':5121}[kind]}
        if normalized:
            item['normalized'] = True
        if bounds:
            item.update(min=a.min(axis=0).tolist(),max=a.max(axis=0).tolist())
        if sparse:
            active = np.flatnonzero(a.any(axis=1)).astype('<u2')
            assert len(active)>0
            item['sparse'] = dict(count=len(active),indices=dict(
                bufferView=self.view(active.tobytes()),componentType=5123),
                values=dict(bufferView=self.view(a[active].tobytes())))
        else:
            item['bufferView'] = self.view(a.tobytes())
        self.doc['accessors'].append(item)
        return len(self.doc['accessors'])-1

    def armature(self,s,scale,ymin):
        nodes = self.doc['nodes']
        matrices = []
        origins = {k:(np.asarray(p)-[0,ymin,0])*scale for k,p in s.pivots.items()}
        origins['Root'] = np.zeros(3)
        for bone in CONTRACT['bones']:
            name,parent = bone['name'],bone['parent']
            node = {'name':name}
            if parent:
                nodes[1+BONES.index(parent)].setdefault('children',[]).append(len(nodes))
                node['translation'] = (origins[name]-origins[parent]).round(9).tolist()
            else:
                node['extras'] = nodes[0]['extras']
            nodes.append(node)
            matrix = np.identity(4)
            matrix[:3,3] = -origins[name]
            matrices.append(matrix.T.ravel())
        self.doc['skins'] = [dict(joints=list(range(1,1+len(BONES))),skeleton=1,
                                  inverseBindMatrices=self.accessor(matrices,'<f4'))]

    def surface(self,mesh,scale,ymin):
        name = mesh.name
        xyz,norm,uv,joints,w,idx,src = index_surface(mesh,scale,ymin)
        attributes = dict(POSITION=self.accessor(xyz,'<f4',bounds=True),
                          NORMAL=self.accessor(norm,'<f4'),TEXCOORD_0=self.accessor(uv,'<u2',True),
                          JOINTS_0=self.accessor(joints,'u1'), WEIGHTS_0=self.accessor(w,'u1',True))
        number = len(self.doc['meshes'])
        prim = dict(attributes=attributes,indices=self.accessor(idx,'<u2'),material=number)
        descriptor = dict(name=name,primitives=[prim])
        if name=='Face':
            descriptor.update(weights=[0]*len(MORPHS),extras=dict(targetNames=MORPHS))
            prim['targets'] = []
            for delta in mesh.moves:
                values = np.asarray([delta.get(i,(0,0,0)) for i in src])*scale
                prim['targets'].append({'POSITION':self.accessor(values,'<f4',bounds=True,sparse=True)})
        self.doc['meshes'].append(descriptor)
        nodes = self.doc['nodes']
        nodes[0]['children'].append(len(nodes))
        nodes.append(dict(name=name,mesh=number,skin=0))
        pbr = dict(baseColorTexture={'index':0},metallicRoughnessTexture={'index':2},metallicFactor=0)
        mat = dict(name=name+'Surface',pbrMetallicRoughness=pbr,occlusionTexture={'index':2},
                   doubleSided=name in ('Groom','MouthInterior'))
        if name in ('Face','Body','Groom'):
            mat['normalTexture'] = dict(index=1,scale=.82)
        if name=='Cornea':
            mat = dict(name='CornealGlass',alphaMode='BLEND',
                       pbrMetallicRoughness=dict(baseColorFactor=[.49,.62,.75,.075],
                                                 metallicFactor=0,roughnessFactor=.075))
        self.doc['materials'].append(mat)
        print(f'{name:16s} {len(xyz):5d} vertices {len(idx)//3:5d} tris',flush=True)

    def pack(self,textures):
        end = len(self.binary)
        before = len(self.doc['bufferViews'])
        for q in (94,90,86,82,78,74,68,62,54,46,38):
            del self.binary[end:]
            del self.doc['bufferViews'][before:]
            images = [jpeg(pixels,quality,subsample) for pixels,quality,subsample in
                      zip(textures,[q,max(35,q-17),81],[2,0,0])]
            self.doc['images'] = [dict(name=name,bufferView=self.view(data),mimeType='image/jpeg')
                                  for name,data in zip(['Albedo','CombNormal','ORM'],images)]
            self.doc['buffers'] = [dict(byteLength=len(self.binary))]
            header = json.dumps(self.doc,separators=(',',':'),allow_nan=False).encode()
            header += b' '*(-len(header)%4)
            binary = self.binary+b'\0'*(-len(self.binary)%4)
            size = len(header)+len(binary)+28
            print('packing',q,size,'texture bytes',list(map(len,images)),flush=True)
            if size < CONTRACT['limits']['maxGlbBytes']:
                return (struct.pack('<4sIII4s',b'glTF',2,size,len(header),b'JSON')+header
                        +struct.pack('<I4s',len(binary),b'BIN\0')+binary)
        raise ValueError(f'Cannot fit geometry ({end}) plus textures in budget')


def build_companion(name):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    s = Species(name)
    build_body_cage(s)
    build_head_cage(s)
    build_ears(s)
    build_directional_groom(s)
    all_y = [p[1] for mesh in s.mesh.values() for p in mesh.xyz]
    ymin = min(all_y)
    scale = 1/(max(all_y)-ymin)
    glb = BinaryGLTF(s)
    glb.armature(s,scale,ymin)
    for mesh in s.mesh.values():
        glb.surface(mesh,scale,ymin)
    payload = glb.pack(bake_pbr(s))
    print(inspect_glb(name,payload),flush=True)
    (ASSETS/(name+'.glb')).write_bytes(payload)


def studio():
    scene = bpy.context.scene
    scene.render.engine = 'BLENDER_EEVEE'
    scene.eevee.taa_render_samples = 32
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = 'PNG'
    scene.render.image_settings.color_mode = 'RGB'
    scene.render.use_file_extension = True
    scene.view_settings.view_transform = 'AgX'
    scene.view_settings.look = 'AgX - Medium High Contrast'
    world = bpy.data.worlds.new('Skylight')
    scene.world = world
    if world.node_tree is None:
        world.use_nodes = True
    sky = world.node_tree.nodes.get('Background')
    sky.inputs[0].default_value = (.61,.72,.92,1)
    sky.inputs[1].default_value = .27
    bpy.ops.mesh.primitive_plane_add(size=200, location=(0,0,-.002))
    floor = bpy.context.object
    mat = bpy.data.materials.new('Cyclorama')
    mat.diffuse_color = (.169,.219,.303,1)
    mat.roughness = 1.
    floor.data.materials.append(mat)
    for x,y,z,power,w,h,col in [
            (-.81,-1.79,1.84,72,.72,.83,(1.,.823,.654)),
            (1.11,-1.63,1.11,28,.47,.52,(.71,.85,1.)),
            (.77,.97,1.76,111,.68,1.39,(1.,.855,.64)),
            (-1.26,.62,.82,35,.75,.9,(.67,.82,1.))]:
        bpy.ops.object.light_add(type='AREA',location=(x,y,z))
        box = bpy.context.object
        box.data.shape = 'RECTANGLE'
        box.data.energy,box.data.size,box.data.size_y,box.data.color = power,w,h,col
        box.rotation_euler = (Vector((0,0,.59))-box.location).to_track_quat('-Z','Y').to_euler()
    # The runtime supplies a glass shader. In EEVEE use actual softbox
    # reflections on the imported dome and let light through to the iris.
    glass = bpy.data.objects['Cornea'].active_material
    glass.surface_render_method = 'BLENDED'
    glass.use_transparency_overlap = False
    tree = glass.node_tree
    tree.nodes.clear()
    out = tree.nodes.new('ShaderNodeOutputMaterial')
    add = tree.nodes.new('ShaderNodeAddShader')
    clear = tree.nodes.new('ShaderNodeBsdfTransparent')
    shine = tree.nodes.new('ShaderNodeBsdfAnisotropic')
    shine.inputs['Roughness'].default_value = .068
    shine.inputs['Color'].default_value = (.114,.12,.128,1)
    for left,right in [(clear,add.inputs[0]),(shine,add.inputs[1]),(add,out.inputs[0])]:
        tree.links.new(left.outputs[0],right)
    bpy.ops.object.camera_add()
    scene.camera = bpy.context.object
    scene.camera.data.type = 'ORTHO'
    return scene


def pose(arm,view):
    from mathutils import Quaternion
    keys = bpy.data.objects['Face'].data.shape_keys.key_blocks
    for key in list(keys)[1:]:
        key.value = 0.
    for bone in arm.pose.bones:
        bone.matrix_basis.identity()
        bone.rotation_quaternion = (1,0,0,0)
    def turn(name,axis,angle):
        bone = arm.pose.bones[name]
        local = (arm.matrix_world @ bone.bone.matrix_local).to_quaternion()
        bone.rotation_mode = 'QUATERNION'
        bone.rotation_quaternion = local.inverted() @ Quaternion(axis,angle) @ local
    def both(key,value):
        for _,side in SIDES:
            keys[key+side].value = value
    if view in MORPHS:
        keys[view].value = 1.
    elif view=='blink':
        both('eyeBlinkUpper',1)
        both('eyeBlinkLower',1)
    elif view=='listening':
        turn('Head',(0,-1,0),.179)
        turn('Ear_L',(1,0,0),.18)
        turn('Ear_R',(0,1,0),.15)
        keys['browInnerUp_L'].value = .86
        both('eyeWide',.27)
    elif view=='smile':
        both('mouthSmile',.93)
        both('cheekSquint',.48)
        both('eyeSquint',.52)
        both('browOuterUp',.3)
        keys['jawOpen'].value = .47
        turn('Jaw',(1,0,0),.143)
    elif view in ('AA','OO','EE','FF'):
        angle,shapes = {
            'AA':(math.radians({'shiba':24,'fox':22,'kitten':21,'owl':30}[arm['species']]),
                  {'jawOpen':.48 if arm['species']=='owl' else 1.}),
            'OO':(.096,{'mouthPucker':.86,'mouthFunnel':.43}),
            'EE':(.056,{'mouthStretch':.96,'mouthSibilant':.16}),
            'FF':(.037,{'mouthLowerBite':1.})
        }[view]
        turn('Jaw',(1,0,0),angle)
        for key,v in shapes.items():
            keys[key].value = v*(.46 if arm['species']=='owl' and key!='jawOpen' else 1.)
    bpy.context.view_layer.update()


def sheet(frames,labels,cols=2):
    return subprocess.run(['python3','-B','-c',"""
import sys,struct,io,json
from PIL import Image,ImageDraw,ImageFont
labels,cols = json.loads(sys.argv[1])
for i,label in enumerate(labels):
    n, = struct.unpack('<I',sys.stdin.buffer.read(4))
    frame = Image.open(io.BytesIO(sys.stdin.buffer.read(n)))
    w,h = frame.size
    if not i:
        canvas = Image.new("RGB",(cols*w,(h+44)*((len(labels)+cols-1)//cols)),(28,34,47))
        draw = ImageDraw.Draw(canvas)
    x,y = i%cols*w,i//cols*(h+44)
    canvas.paste(frame,(x,y))
    draw.text((x+w//2,y+h+22),label,anchor="mm",font=ImageFont.load_default(size=min(25,w//16)),
              fill=(250,235,213))
buf = io.BytesIO()
canvas.save(buf,format="PNG")
sys.stdout.buffer.write(buf.getvalue())
""",json.dumps([labels,cols])],input=b''.join(struct.pack('<I',len(b))+b for b in frames),stdout=subprocess.PIPE,
        check=True).stdout


def highpoly_reference(name):
    """Reconstruct a dense reference from the same uncompressed comb field.

    Run last, on the QA scene only. Weld UV splits before Catmull-Clark to
    prevent the subdivision pass shrinking the skin away from the lid rims.
    """
    relief = bake_pbr(Species(name),relief_only=True)
    height = bpy.data.images.new('Strand relief',width=2048,height=2048,float_buffer=True)
    height.colorspace_settings.name = 'Non-Color'
    rgba = np.ones((2048,2048,4),'f')
    rgba[:,:,:3] = np.clip(.5+relief[::-1,:,None]*.14,0,1)
    height.pixels.foreach_set(rgba.ravel())
    height.update()
    texture = bpy.data.textures.new('Sculpt relief',type='IMAGE')
    texture.image = height
    for part in ('Body','Face'):
        obj = bpy.data.objects[part]
        weld = obj.modifiers.new('Weld UV seams','WELD')
        weld.merge_threshold = .000001
        subdiv = obj.modifiers.new('Sculpt reference','SUBSURF')
        subdiv.render_levels = 3
        subdiv.levels = 2
        subdiv.uv_smooth = 'PRESERVE_BOUNDARIES'
        disp = obj.modifiers.new('Strand relief','DISPLACE')
        disp.texture,disp.texture_coords = texture,'UV'
        disp.strength = .004


def render_qa(name,views):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    file = ASSETS/(name+'.glb')
    inspect_glb(name,file.read_bytes())
    bpy.ops.import_scene.gltf(filepath=str(file))
    arm = next(o for o in bpy.context.scene.objects if o.type=='ARMATURE')
    arm['species'] = name
    assert set(arm.pose.bones.keys())==set(BONES)
    assert bpy.data.objects['Face'].data.shape_keys.key_blocks.keys()[1:] == MORPHS
    assert all(len(bpy.data.objects[m].data.vertices)>0 for m in CONTRACT['meshes'])
    scene = studio()
    cam = scene.camera
    folder = ROOT/'results/companions'/name
    folder.mkdir(exist_ok=True,parents=True)
    eye = (arm.matrix_world @ arm.pose.bones['Eye_L'].head).z
    mouth = (arm.matrix_world @ arm.pose.bones['Jaw'].head).z-.029
    def render(path,view,angle,level,span,res=896,pitch=.062,forward=0.):
        pose(arm,view)
        centre = Vector((0,-forward,level))
        cam.location = centre+Vector((sin(angle),-cos(angle),pitch))*4.
        cam.rotation_euler = (centre-cam.location).to_track_quat('-Z','Y').to_euler()
        cam.data.ortho_scale = span
        scene.render.resolution_x = scene.render.resolution_y = res
        scene.render.filepath = str(path)
        bpy.ops.render.render(write_still=True)
    for view in sorted(views,key=lambda v:v=='comparison'):
        path = folder/(view+'.png')
        if view=='viseme-sheet':
            frames = []
            labels = ('AA','OO','EE','FF')
            for shape in labels:
                render(path,shape,0,mouth+.014,.366,512,.021,.25)
                frames.append(path.read_bytes())
            path.write_bytes(sheet(frames,labels))
        elif view=='morph-sheet':
            frames = []
            for i,key in enumerate(MORPHS):
                level,span = (mouth,.397) if i<8 or i>=24 else (eye,.625)
                render(path,key,0,level,span,320,.012,.22)
                frames.append(path.read_bytes())
            path.write_bytes(sheet(frames,[f'{i:02}  {k}' for i,k in enumerate(MORPHS)],4))
        elif view=='comparison':
            render(path,view,.4,.491,1.162,768,.109)
            packed = path.read_bytes()
            highpoly_reference(name)
            render(path,view,.4,.491,1.162,768,.109)
            path.write_bytes(sheet([packed,path.read_bytes()],['Packed GLB','Subdivision reference']))
        elif view=='eyes-closeup':
            render(path,view,.08,eye,.539,1024,.014,.228)
        elif view in ('smile','blink'):
            render(path,view,0,eye+.012,.889,896,.045,.147)
        else:
            angle = {'three-quarter':.682,'profile':pi/2,'back':pi}.get(view,0)
            render(path,view,angle,.491,1.162,pitch=.111)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--only',choices=CONTRACT['companions'])
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--pack-only',action='store_true')
    mode.add_argument('--render-only',action='store_true')
    parser.add_argument('--views',choices=VIEWS,nargs='+',default=VIEWS)
    args = parser.parse_args(sys.argv[sys.argv.index('--')+1:] if '--' in sys.argv else [])
    names = [args.only] if args.only else CONTRACT['companions']
    ASSETS.mkdir(parents=True,exist_ok=True)
    if not args.render_only:
        for name in names:
            build_companion(name)
        if all((ASSETS/(n+'.glb')).is_file() for n in CONTRACT['companions']):
            write_manifest()
    if not args.pack_only:
        for name in names:
            render_qa(name,args.views)


if __name__=='__main__':
    main()

