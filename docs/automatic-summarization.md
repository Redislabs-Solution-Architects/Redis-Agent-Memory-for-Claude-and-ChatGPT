# Configure automatic summarization

[Back to README](../README.md)

In Redis Cloud, open your Agent Memory service under **Iris → Agent Memory**, then select **Configuration → Edit**. Enable **Automatic summarization** and set **Summarize after** and **Keep most recent**. For example, use 20 and 10 to summarize older messages once a session reaches 20 messages while retaining its most recent 10. These settings apply to every client using that store.

For a fresh store, you can also set these values at creation with the [Redis Iris CLI](https://redis.io/tutorials/getting-started-with-redis-iris/). See [Redis Cloud Agent Memory setup](https://redis.io/docs/latest/operate/iris/agent-memory/create-service/) for the console settings.
