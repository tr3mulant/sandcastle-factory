# sandcastle-factory

Runs a coding agent on one GitHub issue of a dev's own repo, inside a disposable sandbox.

## Language

**Target Repo**:
A GitHub repo, named `owner/repo`, that the factory runs an agent against.
_Avoid_: project, target, client repo

**Sandbox Image**:
The container image an agent runs in for one Target Repo: a Base Image with the Factory Layer on top.
_Avoid_: container, box

**Base Image**:
The part of the Sandbox Image that carries the Target Repo's toolchain, taken from an Override, the repo's devcontainer, or Detection.
_Avoid_: stack image, runtime image

**Factory Layer**:
The part of the Sandbox Image every Target Repo shares: the agent user, its tools, and the agent itself.
_Avoid_: agent layer, sandbox layer

**Stack**:
One supported language toolchain (PHP, Node, Python, Go) a Target Repo can use; a repo may use several.
_Avoid_: language, framework, provider

**Detection**:
Working out a Target Repo's Stacks, versions and extensions from files the repo already declares.
_Avoid_: auto-detect, sniffing

**Override**:
A dev's own per-repo settings, kept in the factory checkout and never in the Target Repo.
_Avoid_: config, customization

**Package List**:
The extra system packages a Target Repo's Sandbox Image installs, kept with its Overrides and grown by the agent as it finds gaps.
_Avoid_: extra packages, deps file

**Run Plan**:
Everything one run needs, worked out up front from the command line, the Overrides and the Target Repo's files, or the reason the run can't go ahead.
_Avoid_: run config, job spec

**Claim Gate**:
The check on the host, before the image build, that lets an agent take an issue only if a human marked it `ready-for-agent` and nobody is assigned; passing it claims the issue.
_Avoid_: approval check, lock

**Hand-back**:
Undoing a claim after a run failed past the Claim Gate: unassigning the issue and swapping `agent:working` back to `ready-for-agent`, with a comment saying why, so the Claim Gate can take it again. Under `--events`, the Frontend does it, not the factory.
_Avoid_: release, unclaim

**Frontend**:
A program that runs the factory for a dev through the Frontend Protocol, such as tidepool.
_Avoid_: client, UI, daemon

**Frontend Protocol**:
The versioned contract between the factory and a Frontend: what the Frontend passes in, what the factory reports back, and who does what.
_Avoid_: events API, wire format

**Signature**:
The ⚓ header every issue comment and PR body the agent posts starts with, saying an AI agent wrote it. A Frontend sets it with `--signature`; the default names the Sandcastle Captain. Posts are signed by who wrote the text: an LLM gets the Signature, the factory's code gets the Harbour Log, the developer's own words get nothing.
_Avoid_: footer, attribution

**Harbour Log**:
The fixed 🌊 header every comment the factory's own code posts (the Hand-back's) starts with, saying it is automated and no agent wrote it.
_Avoid_: automated header, bot footer
