import unittest
from PIL import Image, ImageDraw
from screenpilot_core.navigation import validate_target

class Motion(unittest.TestCase):
    def test_motion(self):
        a = Image.new('RGB',(400,240),'black')
        item = dict(box=[100,100,180,130],label='Play')
        ImageDraw.Draw(a).text((105,105),'Play',fill='white')
        b = a.copy()
        b.paste('white',(300,0,317,240))
        self.assertEqual(validate_target(a,b,item,None)[1],'structure')
        b.paste('white',(80,80,200,150))
        self.assertIsNone(validate_target(a,b,item,None)[0])
        self.assertEqual(validate_target(a,Image.new('RGB',a.size,'white'),item,None)[1],'scene_change')
        b = Image.new('RGB',a.size,'black')
        ImageDraw.Draw(b).text((109,105),'Play',fill='white')
        b.paste('white',(300,0,317,240))
        hit = dict(text='Play',confidence=.98,boundingBox=dict(x=52,y=48,width=80,height=30))
        self.assertEqual(validate_target(a,b,item,lambda _: [hit])[0],(104,100,184,130))
        self.assertIsNone(validate_target(a,b,item,lambda _: [hit,hit])[0])

    def test_banner(self):
        a = Image.new('RGB',(400,240),'black')
        ImageDraw.Draw(a).text((105,105),'Play',fill='white')
        b = a.copy()
        b.paste('white',(0,0,400,40))
        item = dict(box=[100,100,180,130],label='Play')
        self.assertEqual(validate_target(a,b,item,None)[1],'structure')
        b.paste('white',(100,100,180,130))
        self.assertIsNone(validate_target(a,b,item,None)[0])

    def test_labels(self):
        from screenpilot_core.navigation import label_key
        self.assertEqual(label_key('出发！'),label_key(' 出发! '))
        self.assertNotEqual(label_key('购买10'),label_key('购买100'))
        self.assertNotEqual(label_key('确认'),label_key('取消'))
