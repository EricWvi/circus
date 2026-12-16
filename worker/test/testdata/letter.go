// Generate a deterministic US Letter page at 100 dpi with dense glyph-like marks.
package main

import (
	"image"
	"image/jpeg"
	"math/rand"
	"os"
)

func main() {
	im := image.NewGray(image.Rect(0, 0, 850, 1100))
	r := rand.New(rand.NewSource(42))
	for i := range im.Pix {
		im.Pix[i] = 255
	}
	for y := 32; y < 1060; y += 24 {
		for x := 32; x < 815; x += 8 {
			if r.Intn(3) == 0 {
				continue
			}
			for dy := 0; dy < 9; dy++ {
				for dx := 0; dx < 5; dx++ {
					if r.Intn(2) == 0 {
						im.Pix[(y+dy)*850+x+dx] = 0
					}
				}
			}
		}
	}
	if err := jpeg.Encode(os.Stdout, im, nil); err != nil {
		panic(err)
	}
}
