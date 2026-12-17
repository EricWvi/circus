package store

import (
	"math/rand/v2"
	"regexp"
	"strings"
)

const MaxSessionNameBytes = 48

var sessionNamePattern = regexp.MustCompile(`^[a-z0-9]+(-[a-z0-9]+)*$`)

// CheckSessionName validates a name shared by main sessions and agents.
func CheckSessionName(name string) error {
	switch name {
	case "worktrees", "tmp", "local", "library", "attachments":
		return invalid("session name %q is reserved", name)
	}
	if strings.HasPrefix(name, ".") {
		return invalid("session names starting with a dot are reserved")
	}
	if len(name) > MaxSessionNameBytes || !sessionNamePattern.MatchString(name) {
		return invalid("session name must be 1 to %d bytes of lowercase letters and digits separated by single hyphens", MaxSessionNameBytes)
	}
	return nil
}

var sessionAdjectives = strings.Fields(`
	able active adaptable agile alert alive ample apt artful avid
	balanced basic beaming beloved best bold bonny bouncy brave breezy bright brisk bubbly
	calm candid capable careful caring casual centered certain charming cheerful cheery
	chipper civil classic clean clear clever close colorful comfy composed confident
	constant content cool cordial cozy creative crisp curious
	dapper daring dashing dear decent deft deliberate delightful devoted direct distinct
	diverse droll durable eager early earnest easy ebullient earthy easygoing even exact
	expert fair faithful fancy fast fearless fetching fine firm fit fleet flexible floral
	fluent fond frank free fresh friendly frisky fruitful fun funny genial gentle genuine
	glad gleaming global glowing golden good gracious grand grateful great green grounded
	handy happy hardy hearty helpful honest hopeful humble ideal inventive jaunty jazzy
	jolly jovial joyful keen kind kindly lasting lean light limber lively lofty loyal
	lucid lucky lush mellow merry mighty mint modern modest musical natural neat new
	nice nimble noble novel observant open optimal orderly original patient peaceful
	peachy peppy perky persistent plain playful pleasant plucky poetic polished poised
	polite positive precise pretty prime proud pure quick quiet radiant ready real
	refined relaxed reliable vivid rich robust rosy round royal safe sage savvy secure
	serene sharp shiny simple sincere skillful sleek smart smooth snug soft solid
	sparkling spry stable steady stellar strong sunny super sure sweet swift tidy
	timely tireless tough tranquil true trusty upbeat useful valiant vibrant warm wise witty
`)

var sessionNouns = strings.Fields(`
	acorn alder alpaca amber apple aster atlas aurora autumn badge bamboo banyan
	bay beacon bean bear beaver bell berry birch bird blossom blueberry bobcat
	bonfire book breeze brook brush bumblebee bunny cabin cactus canary candle
	canyon cardinal cargo carrot cascade cedar cherry chestnut chickadee cinnamon
	cliff clover cloud coast cocoa comet compass conch copper coral cosmos cove
	crane creek crescent cricket crystal daffodil dahlia daisy dawn deer delta
	dewdrop dolphin dove dragonfly dream drift drum dune eagle eclipse elm ember
	emerald falcon fern finch firefly fjord flamingo flower flute forest fox freesia
	frost galaxy garden garnet gecko ginger ginkgo glacier glade globe glow grove
	gull harbor hare hawk hazel heather hedgehog heron hill honey honeybee ibis
	indigo iris island ivy jade jasmine jay juniper kestrel kiwi koala lagoon
	lake lantern lark laurel lavender leaf lemon lemur lily lime linnet lotus
	lynx maple marble meadow melon meteor mint mist moon moss moth mountain
	myrtle narwhal nectar newt oak oasis ocean olive opal orchid oriole osprey
	otter owl palm panda pansy papaya parrot pebble pelican penguin pepper petal
	pine plum pond poppy prairie prism puffin quartz quill quokka rabbit rainbow
	raven reef ridge ripple river robin rose rosemary ruby sage sail salmon
	sandpiper sapphire seal sequoia shore sky snowdrop sparrow spruce star stone
	stream summit sun swallow teal thistle thrush tiger trill trillium tulip
	turtle valley velvet violet wave whale wheat willow wind wren zebra zinnia
`)

// DrawSessionName returns one candidate. The store reserves it atomically.
func DrawSessionName() string {
	for {
		name := sessionAdjectives[rand.IntN(len(sessionAdjectives))] + "-" + sessionNouns[rand.IntN(len(sessionNouns))]
		if CheckSessionName(name) == nil {
			return name
		}
	}
}
