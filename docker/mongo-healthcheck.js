const deadline = Date.now() + 30000;
while (Date.now() < deadline) {
  try {
    try {
      rs.status();
    } catch (_error) {
      rs.initiate({ _id: "rs0", members: [{ _id: 0, host: "rs0:27017" }] });
    }
    const hello = db.hello();
    if (hello.setName === "rs0" && hello.isWritablePrimary === true) {
      quit(0);
    }
  } catch (_error) {
    // mongod may still be starting
  }
  sleep(1000);
}
quit(1);
