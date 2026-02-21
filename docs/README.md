# YAK

This is a pre-experimental tool playing around with a concept.
The name would be a play on YAML,
[Y]et-[A]nother-[K]ubernetes renderer: but it's not set in stone.

The justification for this tool is that it tries to be a flexible
K8s rendering tool optimized for review-ability.

The biggest existing players in the space are Helm and Kustomize.
Both have challenges (to me at least) as to why they are not
very reviewable.

## Helm

Helm's main problem with reviewability is that the templating language
within helm is just way to un-constraining, it allows users
to do wild things. It's become this way for good reason, you
do need a lot of knobs and whistles to tune applications, and
you need to not just set a value with a possible override, you need
to be able to toggle whole YAML nodes or documents on/off,
handle complex defaults with complex overrides, work around the fact
that arrays are not obviously "mergeable" yet many arrays in k8s
are "dictionary-like" fields (i.e. environment variables, container lists).

Another big challenge with helm is due to this high flexibility,
when you want to run an "off-the-shelf" helm chart like some
cluster addon, the toggle points are just insanely different
from project-to-project. There's just no quick and easy way to
look at a helm chart values and know what would actually get
rendered in the manifest.

Yes it is totally possible to template the helm chart, and,
I think a lot more people should be templating the helm chart perhaps
even on CI to see changes more obviously. But the distance
from the place where you configured the chart and output
manifests is still high and hard to reason about.

## Kustomize

Kustomize in theory seems like it would be the obvious choice then
right? On the surface patches seem like a good constraint to
make the base config and rendered manifests "close" to one another.
Why hasn't it done well against helm then? I think the "patching"
abstraction itself is the problem. Consider the reviewer:
they have to look at the base manifest, consider how the patch
were to behave on the manifest, and then rectify the rendered manifest.
Sure again you could output the rendered manifest on CI, but again,
the the mental model still has this separation. Further,
this patch method is just simply not as flexible as what helm has to offer. Kustomize makes it easy to override like some labels or so,
but it's really hard to toggle whole YAML node/documents on and off
with Kustomize.

The dictionary-_like_ array problem comes to light yet again with kustomize. Whole arrays are dropped in, instead of a clean merge
of the dictionary-like key (env var name, container name, etc).

## Proposed Improvements with a new solution

The point of YAK is to behave a little more like Kustomize
in how it emphasizes the "base" manifest to be closer to the "rendered
manifest". But the main method of injecting variables adopts much
more of a data-transformers sort of approach, instead of a
patching approach. I'm hoping to prove out how a
data-transformer oriented approach is best. I want to have
project specifications look a bit closer to how helm does it
to offer that flexibility, but, I want people writing (and esp. reading)
base manifests that look much more like rendered manifests.

There are other tools I've scanned that seem to do this
in like Python/Starlark/JavaScript, but for better or worse
in the k8s world, YAML kind of is _the_
"final rendered manifest language", so I want the syntax
to look and feel like a templating language inside YAML,
even if it's _NOT_ a templating language. See implementation
for details.

### implementation

While this looks like a templating programming language, it actually
behaves a lot more like a functional programming language (lisp-like behavior).
It's just that the syntax is shoved into YAML as a syntax machine, as
opposed to parantheses. Being in YAML minimizes the complexity of parsing---I'm able to use an excellent off-the-shelf library.

### big decision: JIT recursion vs deterministic typing

Right now the runtime is strictly JIT recursive, which allows
for the most flexibility.

```
$!for:
  $merge.dict:
    - main:
        replicas: 3
    - $.env.appOverrides
```

But, there could be benefits in limiting what can be under
directives ($!):

```
$!for: $.env.apps
```

And I _think_ it may be possible to build typing say off of $.env.

Another approach I'm thinking is perhaps constraining
the user that they must handle $.env..... being empty.
This may make it possible to infer what $.env _could_ be,
but we run the "base" templating assuming that $.env is truly empty.
Still could be tricky, say we have `$!for: $.env.apps`, then,
it's really hard to get the rendering under `$!for`to be useful,
because the`$!for` directive has to assume an empty array.

Still may be desired though, one challenge I have with helm charts
is that the default is far from the template manifests. Perhaps
this constrains folks by requiring their defaults to not be
environment-specified? i.e. this setup where the base project
defines the apps in the first place (not adjustable) but the
environment can decide whether to enable/disable apps.

```
$!for: $.project.apps
$!if: $.env[$loop.key].enabled
```

Ideally the user may want something like this?

```
$!for:
  $merge.dict:
  - $.project.apps
  - $.env.apps
  $opt.mergeDepth: Inf
```

## License

Starting with a relatively restrictive open-source license target for now.
(Apache).
May allow something even more open in the future (MIT, BSD), would rather
start restrictive and open up than the other way.
