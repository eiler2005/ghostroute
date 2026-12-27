package main

import (
	"encoding/json"
	"net"
	"os"
	"testing"

	"google.golang.org/grpc"
	"google.golang.org/protobuf/encoding/protowire"
	"google.golang.org/protobuf/types/known/emptypb"
)

func TestInvalidCountersNeverReturnPartialResults(t *testing.T) {
	for _, broken := range [][]byte{
		{0x0a, 2, 'x'}, {0x1a, 5}, {0x0a, 1, 0x80},
		{0x0a, 2, 0x0a, 0x04}, {0x0a, 2, 0x10, 0x80}, {0x0a, 1, 0x1a},
	} {
		message := append([]byte{0x0a, 3, 0x0a, 1, 'a'}, broken...)
		if counters, err := parseStats(message); err == nil || counters != nil {
			t.Errorf("truncated message returned counters: %v", counters)
		}
	}
	if err := run("invalid"); err == nil {
		t.Fatal("expected listener validation before connecting")
	}
}

// Use a local test service to verify the actual read-only request and JSON
// output. An empty request cannot reset the counters on a stats server.
func TestQueryStatsRoundTrip(t *testing.T) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	const amount = 1<<42 + 7
	server := grpc.NewServer(grpc.UnknownServiceHandler(func(_ any, stream grpc.ServerStream) error {
		if method, _ := grpc.MethodFromServerStream(stream); method != "/v2ray.core.app.stats.command.StatsService/QueryStats" {
			t.Errorf("unexpected method %q", method)
		}
		request := new(emptypb.Empty)
		if err := stream.RecvMsg(request); err != nil {
			return err
		}
		if len(request.ProtoReflect().GetUnknown()) != 0 {
			t.Error("expected an empty request")
		}
		// Unknown fields before and inside the entry must not hide a counter.
		entry := protowire.AppendString([]byte{0x18, 1, 0x0a}, "fixture")
		entry = protowire.AppendVarint(append(entry, 0x10), amount)
		reply := new(emptypb.Empty)
		reply.ProtoReflect().SetUnknown(protowire.AppendBytes([]byte{0x18, 1, 0x0a}, entry))
		return stream.SendMsg(reply)
	}))
	go server.Serve(listener)
	defer server.Stop()

	output, err := os.CreateTemp(t.TempDir(), "counters")
	if err != nil {
		t.Fatal(err)
	}
	defer output.Close()
	original := os.Stdout
	defer func() { os.Stdout = original }()
	os.Stdout = output
	if err := run(listener.Addr().String()); err != nil {
		t.Fatal(err)
	}
	if _, err := output.Seek(0, 0); err != nil {
		t.Fatal(err)
	}
	var result struct{ Stat map[string]uint64 }
	if err := json.NewDecoder(output).Decode(&result); err != nil || len(result.Stat) != 1 || result.Stat["fixture"] != amount {
		t.Fatalf("unexpected counters: %v, %v", result, err)
	}
}
