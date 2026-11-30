package main

import (
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/pkg/sftp"
)

// projectFS serves one local directory via SFTP strictly confined using Go 1.24 os.Root
// (cross-platform: works identically on Windows and macOS with symlink escape protection).
type projectFS struct {
	root *os.Root
}

func cleanRel(name string) (string, error) {
	name = strings.TrimPrefix(name, "/")
	if name == "" {
		return ".", nil
	}
	if strings.ContainsAny(name, "\\:") {
		return "", os.ErrPermission
	}
	return filepath.Localize(name)
}

func (p projectFS) openFileSafe(name string, flags int, truncate bool) (*os.File, error) {
	if info, err := p.root.Lstat(name); err == nil {
		if info.Mode()&os.ModeSymlink != 0 || info.IsDir() {
			return nil, os.ErrPermission
		}
	}
	f, err := p.root.OpenFile(name, flags, 0600)
	if err != nil {
		return nil, err
	}
	if truncate {
		if err := f.Truncate(0); err != nil {
			f.Close()
			return nil, err
		}
	}
	return f, nil
}

func (p projectFS) Fileread(r *sftp.Request) (io.ReaderAt, error) {
	name, err := cleanRel(r.Filepath)
	if err != nil {
		return nil, err
	}
	return p.openFileSafe(name, os.O_RDONLY, false)
}

func (p projectFS) writable(r *sftp.Request) (*os.File, error) {
	name, err := cleanRel(r.Filepath)
	if err != nil {
		return nil, err
	}
	pf := r.Pflags()
	flags := os.O_WRONLY
	if pf.Read {
		flags = os.O_RDWR
	}
	if pf.Creat {
		flags |= os.O_CREATE
	}
	if pf.Excl {
		flags |= os.O_EXCL
	}
	return p.openFileSafe(name, flags, pf.Trunc)
}

func (p projectFS) Filewrite(r *sftp.Request) (io.WriterAt, error)          { return p.writable(r) }
func (p projectFS) OpenFile(r *sftp.Request) (sftp.WriterAtReaderAt, error) { return p.writable(r) }

type dirEntries []os.FileInfo

func (list dirEntries) ListAt(dst []os.FileInfo, off int64) (int, error) {
	if off < 0 || off >= int64(len(list)) {
		return 0, io.EOF
	}
	n := copy(dst, list[off:])
	if n < len(dst) {
		return n, io.EOF
	}
	return n, nil
}

func (p projectFS) Filelist(r *sftp.Request) (sftp.ListerAt, error) {
	name, err := cleanRel(r.Filepath)
	if err != nil {
		return nil, err
	}
	info, err := p.root.Lstat(name)
	if err != nil {
		return nil, err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return nil, os.ErrPermission
	}
	switch r.Method {
	case "Stat", "Lstat":
		return dirEntries{info}, nil
	case "List":
		d, err := p.root.Open(name)
		if err != nil {
			return nil, err
		}
		defer d.Close()
		items, err := d.Readdir(-1)
		return dirEntries(items), err
	}
	return nil, sftp.ErrSSHFxOpUnsupported
}

func (p projectFS) Filecmd(r *sftp.Request) error {
	name, err := cleanRel(r.Filepath)
	if err != nil {
		return err
	}
	if name == "." {
		return os.ErrPermission
	}
	switch r.Method {
	case "Mkdir":
		return p.root.Mkdir(name, 0700)
	case "Rename", "PosixRename":
		to, err := cleanRel(r.Target)
		if err != nil {
			return err
		}
		return p.root.Rename(name, to)
	case "Remove", "Rmdir":
		info, err := p.root.Lstat(name)
		if err != nil {
			return err
		}
		if info.IsDir() != (r.Method == "Rmdir") {
			return os.ErrInvalid
		}
		return p.root.Remove(name)
	case "Setstat":
		a, f := r.Attributes(), r.AttrFlags()
		if f.UidGid || f.Permissions {
			return sftp.ErrSSHFxOpUnsupported
		}
		if f.Size {
			file, err := p.openFileSafe(name, os.O_WRONLY, false)
			if err != nil {
				return err
			}
			defer file.Close()
			if err := file.Truncate(int64(a.Size)); err != nil {
				return err
			}
		}
		if f.Acmodtime {
			return p.root.Chtimes(name, time.Unix(int64(a.Atime), 0), time.Unix(int64(a.Mtime), 0))
		}
		return nil
	}
	return sftp.ErrSSHFxOpUnsupported
}

func (p projectFS) PosixRename(r *sftp.Request) error { return p.Filecmd(r) }
