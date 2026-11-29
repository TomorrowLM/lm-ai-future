# pip install langchain-chroma
import chromadb
from langchain_chroma import Chroma
from core.embedding import GLMEmbeddings

persistent_client = chromadb.PersistentClient()
# 创建 GLM 嵌入模型
embedding_function = GLMEmbeddings()
collection = persistent_client.get_or_create_collection("glm_collection_1")
documents = ["a", "b", "c"]
collection.add(ids=["1", "2", "3"], documents=documents, embeddings=embedding_function.embed_documents(documents))
langchain_chroma = Chroma(
    client=persistent_client,
    collection_name="glm_collection_1",
    embedding_function=embedding_function,
)
print("在集合中有", langchain_chroma._collection.count(), "个文档")
