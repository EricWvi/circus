package webapi

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"

	pb "github.com/EricWvi/circus/gen/go/circus/v1"
	"github.com/EricWvi/circus/internal/store"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/encoding/protowire"
	"google.golang.org/protobuf/proto"
)

// The wire limit alone could allow millions of tiny repeated messages.
// Count the entries before the protobuf decoder allocates them.
type libraryManifestCodec string

var errManifestCount = errors.New("too many files in manifest")

func (c libraryManifestCodec) Name() string { return string(c) }

func (c libraryManifestCodec) Marshal(v any) ([]byte, error) {
	if c == "proto" {
		return proto.Marshal(v.(proto.Message))
	}
	return protojson.Marshal(v.(proto.Message))
}

func (c libraryManifestCodec) Unmarshal(data []byte, v any) error {
	if req, ok := v.(*pb.CreateFolderUploadRequest); ok {
		var err error
		if c == "proto" {
			err = countManifestProto(data)
		} else {
			err = countManifestJSON(data)
		}
		if errors.Is(err, errManifestCount) {
			// Connect wraps codec errors and drops their details. Send a
			// bounded count-only message so the RPC supplies BadRequest.
			req.Files = make([]*pb.CreateFolderUploadRequest_File, store.MaxLibraryFiles+1)
			return nil
		}
		if err != nil {
			return err
		}
	}
	if c == "proto" {
		return proto.Unmarshal(data, v.(proto.Message))
	}
	return (protojson.UnmarshalOptions{DiscardUnknown: true}).Unmarshal(data, v.(proto.Message))
}

func countManifestProto(data []byte) error {
	var files int
	for len(data) > 0 {
		field, kind, n := protowire.ConsumeField(data)
		if n < 0 {
			return protowire.ParseError(n)
		}
		if field == 2 && kind == protowire.BytesType {
			files++
			if files > store.MaxLibraryFiles {
				return errManifestCount
			}
		}
		data = data[n:]
	}
	return nil
}

func countManifestJSON(data []byte) error {
	d := json.NewDecoder(bytes.NewReader(data))
	d.UseNumber()
	if start, err := d.Token(); err != nil || start != json.Delim('{') {
		return fmt.Errorf("expected a folder manifest JSON object")
	}
	var files int
	for d.More() {
		field, err := d.Token()
		if err != nil {
			return err
		}
		value, err := d.Token()
		if err != nil {
			return err
		}
		if field == "files" && value == json.Delim('[') {
			for d.More() {
				files++
				if files > store.MaxLibraryFiles {
					return errManifestCount
				}
				element, err := d.Token()
				if err != nil {
					return err
				}
				if err := skipManifestJSONValue(d, element); err != nil {
					return err
				}
			}
			if _, err := d.Token(); err != nil {
				return err
			}
		} else if err := skipManifestJSONValue(d, value); err != nil {
			return err
		}
	}
	_, err := d.Token()
	return err
}

func skipManifestJSONValue(d *json.Decoder, value json.Token) error {
	if value != json.Delim('[') && value != json.Delim('{') {
		return nil
	}
	for depth := 1; depth > 0; {
		token, err := d.Token()
		if err != nil {
			return err
		}
		switch token {
		case json.Delim('['), json.Delim('{'):
			depth++
		case json.Delim(']'), json.Delim('}'):
			depth--
		}
	}
	return nil
}
