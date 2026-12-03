"""Derive the other four facial rigs from existing OneAD expression crops.

Local image processing only. Uses the reference hand study only for Cora; the other creatures
express thought through their eyes, brows and mouths. Run from the repository root; Pillow/NumPy/SciPy required.
"""
import json
from pathlib import Path
import numpy as np
from PIL import Image, ImageDraw, ImageFilter
from scipy.sparse import coo_matrix
from scipy.sparse.linalg import spsolve

ROOT = Path(__file__).resolve().parents[3]
SOURCE = ROOT / "output/onead-face-study"
OUTPUT = ROOT / "apps/desktop/src/renderer/src/assets/onead/motion"
N = 328
DEFINITIONS = {
    "archie": {
        "eyes": [{"x":119,"y":123,"rx":11,"ry":11,"mode":"dot"},{"x":217,"y":123,"rx":11,"ry":11,"mode":"dot"}],
        "pupils": [(119,123,10),(217,123,10)], "neutral": (45,166,288,196),
        "open": [(45,140),(75,151),(165,160),(268,147),(295,138),(292,162),(274,192),(243,211),(206,225),(161,229),(111,218),(72,196),(50,171)],
        "openBox": (44,138,296,231), "openTarget": (47,164,286,246),
        "frown": (115,181,231,232), "frownTarget": (102,165,231,208),
        "brows": [{"x":119,"y":91,"width":28},{"x":217,"y":91,"width":28}],
        "pivot": {"x":166,"y":181},
        "ink":"#624023",
    },
    "ben": {
        "eyes": [{"x":80,"y":124,"rx":16,"ry":16,"mode":"dot"},{"x":243,"y":122,"rx":16,"ry":16,"mode":"dot"}],
        "pupils": [(80,124,15),(243,122,15)], "neutral": (84,207,241,241),
        "open": [(71,200),(89,190),(120,188),(165,187),(214,179),(246,173),(259,180),(267,197),(263,221),(248,248),(222,268),(185,282),(150,286),(114,278),(88,258),(72,232),(66,213)],
        "openBox": (64,171,269,289), "openTarget": (76,210,254,312),
        "frown": (90,216,244,255), "frownTarget": (92,214,240,247),
        "brows": [{"x":80,"y":88,"width":40},{"x":243,"y":88,"width":40}],
        "pivot": {"x":165,"y":223},
        "ink":"#2b4230",
    },
    "cora": {
        "eyes": [{"x":131,"y":185,"rx":30,"ry":26,"mode":"white"},{"x":213,"y":175,"rx":25,"ry":24,"mode":"white"}],
        "pupils": [(134,185,13),(210,175,12)], "neutral": (134,205,230,270),
        "eyeShapes": [[(102,181),(108,170),(120,162),(137,163),(151,173),(160,188),(151,203),(134,212),(117,210),(106,201)],[(193,168),(203,157),(218,150),(230,155),(239,168),(236,183),(224,194),(209,194),(198,185)]],
        "open": [(129,232),(136,218),(154,215),(173,218),(195,213),(213,209),(226,214),(232,226),(230,248),(219,273),(203,292),(187,302),(172,300),(155,286),(140,263)],
        "openBox": (127,208,234,304), "openTarget": (140,215,224,292),
        "frown": (110,202,202,255), "frownTarget": (143,216,222,261),
        "brows": [{"x":132,"y":147,"width":29},{"x":213,"y":130,"width":27}],
        "pivot": {"x":182,"y":239}, "hand": {"x":82,"y":224,"width":140,"height":133},
        "ink":"#513833", "hue":0.05,"saturation":0.95,"brightness":1.0,
    },
    "echo": {
        "eyes": [{"x":105,"y":131,"rx":17,"ry":18,"mode":"dot"},{"x":220,"y":131,"rx":17,"ry":18,"mode":"dot"}],
        "pupils": [(105,131,17),(220,131,17)], "neutral": (119,182,199,239),
        "open": [(59,149),(76,150),(117,157),(155,164),(199,160),(233,148),(250,150),(262,163),(262,188),(249,218),(230,242),(200,263),(161,274),(125,271),(92,257),(70,233),(56,206),(50,180)],
        "openBox": (48,146,265,277), "openTarget": (98,185,232,272),
        "frown": (105,184,218,224), "frownTarget": (117,194,212,224),
        "brows": [{"x":105,"y":94,"width":35},{"x":220,"y":94,"width":35}],
        "pivot": {"x":164,"y":207},
        "ink":"#2c5366",
    },
}

def mask(shape):
    result = Image.new("L", (N,N)); draw = ImageDraw.Draw(result)
    if isinstance(shape[0], (tuple,list)): draw.polygon(shape, fill=255)
    else: draw.ellipse(shape, fill=255)
    return result.filter(ImageFilter.GaussianBlur(0.8))

def layer(image, alpha):
    result = image.convert("RGBA"); result.putalpha(alpha); return result

def inpaint(image, alpha):
    pixels = np.asarray(image.convert("RGB")).astype(float)
    region = np.asarray(alpha) > 2
    ys,xs = np.where(region); ids=np.arange(len(xs)); lookup=np.full(region.shape,-1,dtype=int);lookup[ys,xs]=ids
    rows=[];cols=[];values=[];rhs=np.zeros((len(xs),3));degree=np.zeros(len(xs))
    for dx,dy in ((1,0),(-1,0),(0,1),(0,-1)):
        nx,ny=xs+dx,ys+dy; valid=(nx>=0)&(nx<N)&(ny>=0)&(ny<N);current=ids[valid];nx=nx[valid];ny=ny[valid]
        degree[current]+=1;neighbor=lookup[ny,nx];inside=neighbor>=0
        rows.extend(current[inside]);cols.extend(neighbor[inside]);values.extend([-1]*int(inside.sum()))
        rhs[current[~inside]]+=pixels[ny[~inside],nx[~inside]]
    rows.extend(ids);cols.extend(ids);values.extend(degree)
    matrix=coo_matrix((values,(rows,cols)),shape=(len(xs),len(xs))).tocsc()
    pixels[ys,xs]=spsolve(matrix,rhs)
    return Image.fromarray(np.clip(np.rint(pixels),0,255).astype(np.uint8))

def normalized_mouth(image, alpha, source_box, target_box):
    crop=layer(image,alpha).crop(source_box)
    x0,y0,x1,y1=target_box
    crop=crop.resize((x1-x0,y1-y0),Image.Resampling.LANCZOS)
    result=Image.new("RGBA",(N,N));result.alpha_composite(crop,(x0,y0));return result

metadata={}
for name, definition in DEFINITIONS.items():
    dest=OUTPUT/name;dest.mkdir(parents=True,exist_ok=True)
    face=Image.open(SOURCE/f"{name}-neutral-256.png").convert("RGB").resize((N,N),Image.Resampling.LANCZOS)
    joy=Image.open(SOURCE/f"{name}-joy-256.png").convert("RGB").resize((N,N),Image.Resampling.LANCZOS)
    anger=Image.open(SOURCE/f"{name}-anger-256.png").convert("RGB").resize((N,N),Image.Resampling.LANCZOS)
    mouth_mask=mask(definition["neutral"])
    pupil_masks=[mask((x-r,y-r,x+r,y+r)) for x,y,r in definition["pupils"]]
    eye_masks=[mask(points) for points in definition["eyeShapes"]] if "eyeShapes" in definition else pupil_masks
    merged=Image.fromarray(np.maximum.reduce([np.asarray(mouth_mask),*[np.asarray(m) for m in eye_masks]]))
    base=inpaint(face,merged.filter(ImageFilter.MaxFilter(3)))
    if name=="cora":
        # Skin under the lenses is needed when eyelids close; retain glasses as
        # a separate foreground so the frames never blink, squash, or move.
        skin=face.crop((161,117,194,147)).resize((N,N),Image.Resampling.BILINEAR)
        for alpha in eye_masks: base=Image.composite(skin,base,alpha)
    assets={"base":base,"neutralMouth":layer(face,mouth_mask)}
    for index,side in enumerate(("leftEye","rightEye")):
        assets[side+"Pupil"]=layer(face,pupil_masks[index])
        assets[side]=layer(inpaint(face,pupil_masks[index]),eye_masks[index]) if name=="cora" else Image.new("RGBA",(N,N))
    assets["openMouth"]=normalized_mouth(joy,mask(definition["open"]),definition["openBox"],definition["openTarget"])
    assets["thinkingMouth"]=normalized_mouth(anger,mask(definition["frown"]),definition["frown"],definition["frownTarget"])
    overlay_mask=Image.new("L",(N,N))
    if name=="cora":
        draw=ImageDraw.Draw(overlay_mask)
        draw.polygon([(60,157),(79,149),(114,150),(151,160),(171,169),(170,191),(160,207),(143,220),(117,222),(96,210),(82,191),(69,176)],fill=255)
        draw.polygon([(167,163),(190,145),(225,132),(267,125),(284,129),(282,145),(269,169),(252,190),(230,204),(207,203),(190,193),(180,177)],fill=255)
        draw.polygon([(82,166),(106,159),(130,162),(151,173),(159,188),(149,203),(134,211),(117,212),(101,201),(91,187)],fill=0)
        draw.polygon([(190,165),(210,149),(235,139),(266,135),(268,148),(253,174),(235,190),(215,194),(202,186),(194,176)],fill=0)
        draw.polygon([(151,164),(190,156),(195,173),(163,178)],fill=255)
    assets["overlay"]=layer(face,overlay_mask.filter(ImageFilter.GaussianBlur(0.5)))
    if name=="cora":
        hand=Image.open(ROOT/"output/duck-motion-prototype/assets/thinkingHand.png").convert("RGBA")
        hsv=np.asarray(hand.convert("RGB").convert("HSV")).astype(float)
        hsv[:,:,0]=definition["hue"]*255;hsv[:,:,1]=np.clip(hsv[:,:,1]*definition["saturation"],0,255);hsv[:,:,2]=np.clip(hsv[:,:,2]*definition["brightness"],0,255)
        tinted=Image.fromarray(np.rint(hsv).astype(np.uint8),mode="HSV").convert("RGB");tinted.putalpha(hand.getchannel("A"));assets["thinkingHand"]=tinted
    elif (dest/"thinkingHand.png").exists():
        (dest/"thinkingHand.png").unlink()
    for key,image in assets.items(): image.save(dest/f"{key}.png")
    metadata[name]={key:definition[key] for key in ("eyes","brows","pivot","ink")}
    if name=="cora": metadata[name]["hand"]=definition["hand"]
    assert all(np.isfinite(np.asarray(image)).all() for image in assets.values())
    print(f"Prepared {name}: {len(assets)} layers")
OUTPUT.mkdir(parents=True,exist_ok=True)
(OUTPUT/"rigs.json").write_text(json.dumps(metadata,indent=2)+"\n")
