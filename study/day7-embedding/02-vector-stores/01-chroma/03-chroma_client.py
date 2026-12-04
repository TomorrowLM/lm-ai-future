# pip install langchain-chroma
import chromadb
from langchain_chroma import Chroma
from core.embedding import GLMEmbeddings

# 创建本地持久化客户端；默认将数据保存在当前工作目录下的 chroma 文件夹中。
persistent_client = chromadb.PersistentClient()
# 创建 GLM 嵌入模型，用于把文档文本转换为向量。
embedding_function = GLMEmbeddings()

# 获取已有集合；如果集合不存在，则创建它。
collection = persistent_client.get_or_create_collection("glm_collection_1")

# 为每条文档指定唯一 ID，并生成对应的向量后写入集合。
documents = ["a", "b", "c"]
collection.add(ids=["1", "2", "3"], documents=documents, embeddings=embedding_function.embed_documents(documents))

# 将同一个客户端和集合交给 LangChain，后续可通过向量存储接口检索。
langchain_chroma = Chroma(
    client=persistent_client,
    collection_name="glm_collection_1",
    embedding_function=embedding_function,
)

# 查询集合中的记录数；_collection 是底层集合对象。
print("在集合中有", langchain_chroma._collection.count(), "个文档")
