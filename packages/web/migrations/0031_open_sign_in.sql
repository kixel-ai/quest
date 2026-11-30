-- Anyone with a GitHub account signs in: `people` is everyone who has, and `admin` marks who runs this deployment.

-- What the person may do in each repository they are listed for, as their access listing's `permissions` says: 1 read
-- (pull or triage), 2 write (push), 3 maintain (maintain or admin). A row from before this migration counts as read
-- until the person's access is next read, which their next request does since `access_at` starts null.
ALTER TABLE readers ADD COLUMN access INTEGER NOT NULL DEFAULT 1;

-- When the person's access was last read from GitHub, epoch ms; null until it is. A request after it is stale reads it
-- again, so only people who use the site cost GitHub requests.
ALTER TABLE people ADD COLUMN access_at INTEGER;

-- Whether the person's access is unknown: their last access read failed, or none has run yet. Until a read succeeds,
-- their rows grant nothing, and what needs one is asked again rather than refused. A person from before this migration
-- starts unknown, since their rows count as read until their first read.
ALTER TABLE people ADD COLUMN access_unknown INTEGER NOT NULL DEFAULT 1;

-- The repository's generation, which a new one replaces each time it is indexed, moves to another installation, or
-- changes visibility. A readers row records the one its listing began under, and while any of the person's rows is not
-- current, as when a listing crossed a change, their access is unknown until it is read again, which their next
-- request does.
ALTER TABLE repositories ADD COLUMN generation INTEGER NOT NULL DEFAULT 0;
ALTER TABLE readers ADD COLUMN generation INTEGER NOT NULL DEFAULT 0;
-- Whether GitHub last said the App receives `repository` events, as one created from the manifest does, at the end of a
-- sweep that read every installation. Until it does, no repository counts as public here, since one going private
-- might send no delivery to hide it.
ALTER TABLE app ADD COLUMN subscribed INTEGER NOT NULL DEFAULT 0;

-- The last generation handed out. Every new one is the next, never one a repository held before, even one removed and
-- indexed again, so a listing that began before either never matches it.
CREATE TABLE generations (id INTEGER PRIMARY KEY CHECK (id = 1), last INTEGER NOT NULL);
INSERT INTO generations (id, last) VALUES (1, 0);

-- Counts each time everyone's access is marked stale, as when an installation changed, in one write however many people
-- signed in. A person's `access_epoch` is the one their last stamped read began under; under an older one, their next
-- request reads it again.
CREATE TABLE access_epoch (id INTEGER PRIMARY KEY CHECK (id = 1), epoch INTEGER NOT NULL);
INSERT INTO access_epoch (id, epoch) VALUES (1, 0);
ALTER TABLE people ADD COLUMN access_epoch INTEGER NOT NULL DEFAULT 0;

-- A `quest login` code a signed-in person approved, until the machine showing it collects its token or it expires.
-- One per person, so what one person can make this hold is bounded by people, never by requests.
CREATE TABLE logins (
	github_id INTEGER PRIMARY KEY REFERENCES people (github_id) ON DELETE CASCADE,
	-- The code as `quest login` shows it, without its dash.
	user_code TEXT NOT NULL UNIQUE,
	-- Epoch ms.
	expires_at INTEGER NOT NULL
);

-- Who opened each pull request, by GitHub id, which unlike a login is never renamed or reused; null until the index
-- next reads it. Kept now so the history is whole once people who cannot push post sessions for their own.
ALTER TABLE pulls ADD COLUMN author_id INTEGER;
ALTER TABLE closed_pulls ADD COLUMN author_id INTEGER;

-- When an admin blocked the person, epoch ms: they cannot sign in, and their sessions and tokens are gone.
ALTER TABLE people ADD COLUMN blocked_at INTEGER;
-- Counts each time the person was blocked, and each time what they sent was taken off the views, so a sign-in that began
-- before a block, even one lifted since, starts no session, and a factory report kept before one is not served after.
ALTER TABLE people ADD COLUMN blocks INTEGER NOT NULL DEFAULT 0;
-- Whether revoking the person's GitHub grant began: until a new sign-in replaces it, the token acts for nobody, and is
-- kept only so revoking again retries what GitHub failed.
ALTER TABLE tokens ADD COLUMN revoking INTEGER NOT NULL DEFAULT 0;
