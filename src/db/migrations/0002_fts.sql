-- 0002: FTS5 external-content index over posts.body, kept in sync by triggers.
CREATE VIRTUAL TABLE posts_fts USING fts5(body, content='posts', content_rowid='rowid');

CREATE TRIGGER posts_ai AFTER INSERT ON posts BEGIN
  INSERT INTO posts_fts(rowid, body) VALUES (new.rowid, new.body);
END;

CREATE TRIGGER posts_ad AFTER DELETE ON posts BEGIN
  INSERT INTO posts_fts(posts_fts, rowid, body) VALUES ('delete', old.rowid, old.body);
END;

CREATE TRIGGER posts_au AFTER UPDATE OF body, deleted_at ON posts BEGIN
  INSERT INTO posts_fts(posts_fts, rowid, body) VALUES ('delete', old.rowid, old.body);
  INSERT INTO posts_fts(rowid, body) VALUES (new.rowid, new.body);
END;
