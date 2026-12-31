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
The check on the host, before the image build, that lets an agent take an issue only if a human marked it `ready-for-agent`, it is not labeled `ready-for-human`, and nobody is assigned. A run that passes it takes the Claim, or is refused when another run holds it.
_Avoid_: approval check, lock

**Claim**:
One run's hold on an issue: a marker in the Target Repo that only one run can create. A run takes it at the Claim Gate, before it edits the issue, and only the run that holds it edits the issue's labels and assignee, which show the Claim to a human. It is dropped when the run ends, or cleared at the end of a Hand-back that someone else does.
_Avoid_: lock, lease, reservation, release

**Hand-back**:
Undoing the edits of a claim after a run failed past the Claim Gate: unassigning the issue and swapping `agent:working` for a queue label, with a comment saying why. It happens while the Claim is still held, and the Claim ends with it. Under `--events`, the Frontend does it, not the factory, and clears the Claim as its last step.
_Avoid_: release, unclaim

**Frontend**:
A program that runs the factory for a dev through the Frontend Protocol.
_Avoid_: client, UI, daemon

**Frontend Protocol**:
The versioned contract between the factory and a Frontend: what the Frontend passes in, what the factory reports back, and who does what.
_Avoid_: events API, wire format

**Lease**:
The factory's promise to a Frontend that its next stdout line comes within `within` seconds. Every stdout line renews it, and a `lease` line sets its length. Every timeout the factory sets is shorter than the Lease declared before it, so an expired Lease means the factory itself is stuck.
_Avoid_: heartbeat, keepalive, ping (those are pulses on a timer, and the factory sends none)

**Step**:
One stage of the agent run, `sandbox`, `install`, `agent` or `close`, each announced to a Frontend with its own Lease. Not a build's `phase`.
_Avoid_: phase, stage

**Factory Version**:
One commit of the factory's code with its own installed dependencies, kept beside other Factory Versions so that a run finishes on the one it started on.
_Avoid_: release, build, install (and bare "version", which is the Frontend Protocol's first line)

**State Version**:
The number a Factory Version carries that says whether it can share a Target Repo's clone, locks, Package List and Claims with another Factory Version running beside it: the same number means it can.
_Avoid_: schema version, compat level

**Drain**:
The wait before the factory moves to a Factory Version with a different State Version: no new run starts until the runs on the old State Version have ended.
_Avoid_: maintenance mode, freeze, lock

**Launcher**:
The one way to start a run, for a dev and for a Frontend: it picks the current Factory Version and starts the run on it.
_Avoid_: entry script, wrapper, runner

**Signature**:
The header every issue comment and PR body the factory posts starts with, whether the agent or the factory's code wrote it. A Frontend sets it with `--signature`; otherwise the run uses the default.
_Avoid_: footer, attribution, harbour log
